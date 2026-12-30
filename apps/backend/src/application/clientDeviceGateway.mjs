import { desktopSsh } from "./desktopSsh.mjs";
import { desktopCollaboration, localCollaboration } from "./clientCollaborationAPI.mjs";
import { canReadWorkspaceFiles, workspaceFiles } from "./clientWorkspaceFiles.mjs";
import { sessionOwnerRoute, workspacePath } from "./hostWorkspaceRelay.mjs";
import { localDeviceIcon } from "./deviceIcon.mjs";
import { currentBuild } from "./backendBuildInfo.mjs";
import { handleBackendUpgrade } from "./backendUpgradeService.mjs";
import { validWorkloadPolicy } from "../runtime/backendUpgradeRunner.mjs";
import { HostReadRelay } from "./hostReadRelay.mjs";
import { browseProjectDirectory, projectDirectoryRoots, saveProjectDirectoryRoots } from "./clientProjectDirectories.mjs";
import { clientWorkerSessionDeletionPlan, projectCreationResult, wantsCreationResult } from './clientEntityCommands.mjs';
import { clientAutomationCommand, clientAutomationDetail } from "./clientAutomationAPI.mjs";
import { chatCreationResult } from "./desktopChatCreationHttp.mjs";
import { sessionSyncRequestId, sessionSyncPath, SessionSyncSocketServer } from "./sessionSyncSocket.mjs";
import { handleSessionArtifactHttp } from './sessionArtifactHttp.mjs';
import { hasSessionRequestHeaders } from "../utils/sessionRequestHeaders.mjs";
import { withDetailScope, refreshDetailScope } from "./detailRequestScope.mjs";
import { messageImageResponse } from "./messageImageResponse.mjs";
import { logHttpFailure, logError } from "../utils/errorDiagnostics.mjs";
import { AsyncCoordinationProgressService } from './asyncCoordinationServices.mjs';
import https from "node:https";
import { clientSafeJSONStringify } from "../utils/unicodeText.mjs";
import { readFile } from "node:fs/promises";
import { createReadStream } from "node:fs";
import { ClientDeviceAuthority, deviceError, pairedDeviceActor } from "./clientDeviceAuthority.mjs";
import { ClientEventStream, parseRealtimeResumeQuery } from "./clientEventStream.mjs";
import { ClientInspectorStream } from "./clientInspectorStream.mjs";
import { detailServiceFor, acceptsNativeDetail, sendNegotiatedDetailSnapshot, detailCapabilitiesUpdate, requestsNativeBusiness, sendNativeBusinessSnapshot } from "./detailDocumentService.mjs";
import { readDetailV2Request } from "./detailV2JSON.mjs";
import { detailV2GetNegotiation, detailV2PinnedAuthenticate } from "./detailV2Negotiation.mjs";
import { createDetailBusinessActionService } from "./detailBusinessActionComposition.mjs";
import { handleDetailActionHttp } from "./detailActionHttpAdapter.mjs";
import { ClientResourceAPI } from "./clientResourceAPI.mjs";
import { TaskIntegrationAcceptanceService } from "./taskIntegrationAcceptanceService.mjs";
import { integrationJobAccepted, worktreeErrorBody } from "./repositoryWorkspaceHttpApi.mjs";
import { handleChildTaskDeliveryHttp } from "./childTaskDeliveryHttp.mjs";

// Delegated workspaces can already list chat roles. Keep settings, descriptions
// and other controls off their directory and push channels.
export function workspaceRolePage(page) {
  return { ...page, items: page.items.map(({ id, name, status, avatarReference, updatedAt }) =>
    ({ id, name, status, avatarReference, updatedAt })) };
}

export const reply = (response, status, body) => {
  logHttpFailure("clientDeviceGateway.response", response, status, body);
  response.writeHead(status, { "content-type": "application/json", "cache-control": "no-store",
    "x-content-type-options": "nosniff" });
  response.end(clientSafeJSONStringify(body));
};
export const bearer = request => /^Bearer ([A-Za-z0-9_-]{43})$/.exec(request.headers.authorization ?? "")?.[1];
function isLocalAdmin(request, authority, token) {
  return request.socket.encrypted !== true
    && ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(request.socket.remoteAddress)
    && authority.checkAdmin(token);
}

function isDesktopRequest(request) {
  return request.headers["x-corptie-relay-cloud-device-id"] === undefined
    && (request.headers["x-corptie-local-client"] === "desktop" || request.url === sessionSyncPath);
}

const decode = (value, code) => {
  try { return decodeURIComponent(value); } catch { throw deviceError(code, 400); }
};
async function body(request, maxBytes = 4096) {
  if (!/^application\/json(?:;|$)/i.test(request.headers["content-type"] ?? "")) throw deviceError("JSON_REQUIRED", 415);
  let size = 0;
  const chunks = [];
  for await (const chunk of request) {
    size += chunk.length;
    if (size > maxBytes) throw deviceError("BODY_TOO_LARGE", 413);
    chunks.push(chunk);
  }
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error();
    return value;
  } catch { throw deviceError("INVALID_JSON", 400); }
}

/** Streams a host-verified managed file; the path was resolved by the read API and is never echoed back. */
function streamFile(response, { path, contentType, size, etag }) {
  return new Promise(resolve => {
    const stream = createReadStream(path);
    stream.once("error", () => {
      if (!response.headersSent) reply(response, 404, { code: "AVATAR_NOT_FOUND" }); else response.destroy();
      resolve();
    });
    stream.once("open", () => {
      response.writeHead(200, { "content-type": contentType, "content-length": size, etag,
        "cache-control": "private, max-age=0, must-revalidate", "x-content-type-options": "nosniff" });
      stream.pipe(response);
    });
    response.once("close", () => { stream.destroy(); resolve(); });
  });
}

/** Separate TLS listener with a closed route list; never forwards to the legacy router. */
const sendClientReply = reply;
const readClientBody = body;

export class ClientDeviceGateway {
  constructor(authority, { getSshWorkspaceServices = null, readAPI = null, sessionAPI = null, controlAPI = null, worktreeAPI = null,
    detailActionService = null, detailWritesAllowed = false, resourceWritesAllowed = true, automationNotifications = null, userDecisionNotices = null, verificationBudgetService = null,executionChecklistService=null } = {}) {
    this.verificationBudgetService = verificationBudgetService;
    this.executionChecklists=executionChecklistService;
    if (typeof detailWritesAllowed !== "boolean") throw deviceError("DETAIL_GATE_INVALID", 500);
    this.authority = authority;
    this.hostRelay = new HostReadRelay(authority, getSshWorkspaceServices, readAPI, sessionAPI?.store);
    this.hostRelay.maintainBackend = input => this.maintainBackend(input);
    this.readAPI = readAPI;
    this.sessionAPI = sessionAPI;
    this.resourceWritesAllowed=resourceWritesAllowed;
    this.detailWritesAllowed = detailWritesAllowed;
    this.detailActions = detailActionService ?? (sessionAPI?.inspector?.store ? createDetailBusinessActionService({ commandAPI: sessionAPI,
      inspector: sessionAPI.inspector, documentService: detailServiceFor(sessionAPI.inspector.store) }) : null);
    this.controlAPI = controlAPI;
    this.worktreeAPI = worktreeAPI;
    this.resourceAPI = sessionAPI?.inspector?.artifacts ? new ClientResourceAPI({ store: sessionAPI.inspector.artifacts.store,
      artifacts: sessionAPI.inspector.artifacts, writesAllowed: resourceWritesAllowed }) : null;
    this.inspectorEvents = new ClientInspectorStream({ snapshot: (identity, id) => this.sessionAPI.inspector.snapshot(identity, id) });
    this.sessionSync = new SessionSyncSocketServer(this);
    this.events = new ClientEventStream({
      onSessionChange: (ids, summaries) => this.sessionSync.wake(ids, summaries),
      automationNotifications, operationNotices:()=>verificationBudgetService?.pendingNotices() ?? [],
      userDecisionNotices,
      inventoryChanges: after => this.readAPI.store.readClientInventoryChanges(after),
      stateSnapshot: async () => this.readAPI?.realtimeSnapshot?.() ?? null,
      controlPage: this.controlAPI && (async (kind, workspaceOnly) => {
        const page = await this.controlAPI.list(kind);
        if (workspaceOnly) return { kind, ...workspaceRolePage(page) };
        return { kind, ...page, resourceRevision: await this.controlAPI.resourceRevision() };
      }),
      controlSnapshot: async () => this.controlAPI?.realtimeSnapshot?.() ?? null,
      timeline: async (identity, sessionId, after, options) =>
        this.sessionAPI?.realtimeTimeline?.(identity, sessionId, after, options) ?? null
    });
    this.sockets = new Map();
    this.onRevoke = id => {
      for (const key of this.hostRelay.active.keys()) {
        const [hostId, deviceId] = JSON.parse(key);
        if (deviceId === id) this.hostRelay.drop(hostId, id);
      }
      if (this.sessionAPI?.inspector?.store) detailServiceFor(this.sessionAPI.inspector.store)
        .clearCache({ serverId: this.authority.state.serverId, principalId: `device:${id}` });
      for (const [socket, owner] of this.sockets) if (owner === id) socket.destroy();
    };
  }

  deviceInventory() {
    const inventory = this.authority.list();
    const active = new Map();
    for (const { deviceId, route } of this.sessionSync.deviceRoutes.values()) active.set(deviceId, route);
    for (const client of this.events.clients) {
      if (client.route && !client.closed) active.set(client.deviceId, client.route);
    }
    return { ...inventory, hostShares: this.hostRelay.list(), incomingHostGrants: this.hostRelay.incoming(), devices: inventory.devices.map(device =>
      !device.revoked && active.has(device.id) ? { ...device, activeRoute: active.get(device.id) } : device) };
  }

  authenticateRequest(request) {
    if (request.headers["x-corptie-host-key"] !== undefined) {
      if (!this.localGrantChannel(request)) throw deviceError("HOST_ACCESS_DENIED", 403);
      const grant = this.hostRelay.delegatedGrant(request.headers);
      const workspaceOwner = Boolean(grant.gatewayId && grant.deviceId === grant.gatewayId);
      if (request.url !== sessionSyncPath && !workspacePath(request.method, request.url, workspaceOwner))
        throw deviceError("HOST_ACCESS_DENIED", 403);
      // Workspace enrollment verifies that the SSH login owns the target service.
      return { deviceId: grant.principalId, serverId: this.authority.state.serverId, name: grant.deviceName, sshWorkspace: true, workspaceOwner };
    }
    const value = bearer(request);
    if (isLocalAdmin(request, this.authority, value)) {
      const peer = request.headers["x-corptie-relay-cloud-device-id"];
      if (peer !== undefined) {
        if (this.windowsCloudPeers) {
          if (!this.windowsCloudPeers.has(peer) ||
              (request.url !== sessionSyncPath && !workspacePath(request.method, request.url)))
            throw deviceError("HOST_ACCESS_DENIED", 403);
          return { ...this.authority.authenticateCloudRelayPeer(peer), pairedDevice: true, cloudWorkspace: true };
        }
        return { ...this.authority.authenticateCloudRelayPeer(peer), pairedDevice: true };
      }
      if (isDesktopRequest(request)) {
        const hostRoute = request.url === "/client/v1/hosts" || request.url?.startsWith("/client/v1/hosts/");
        return { deviceId: hostRoute ? this.authority.state.serverId : "desktop-session-sync", name: "Corptie Desktop", serverId: this.authority.state.serverId, desktopOwner: true };
      }
      // Compatibility for old Mac relays. Never accept a peer header from TLS
      // or a paired-device credential; only the local admin is a relay authority.
      return { deviceId: "cloud-relay-connector", name: "Corptie Cloud Relay", serverId: this.authority.state.serverId };
    }
    if (request.headers["x-corptie-relay-cloud-device-id"] !== undefined) throw deviceError("DEVICE_AUTH_REQUIRED");
    return { ...this.authority.authenticate(value), pairedDevice: true };
  }

  // A closed connection must not erase the original peer address. Continue
  // checking live credentials and grants until the message is admitted.
  creationAuthenticator({ method, url, headers, socket }) {
    const peer = { method, url, headers, socket: { encrypted: socket.encrypted, remoteAddress: socket.remoteAddress } };
    return () => this.authenticateRequest(peer);
  }

  localGrantChannel(request) {
    return !request.socket.encrypted && ["::1","127.0.0.1","::ffff:127.0.0.1"].includes(request.socket.remoteAddress)
      && !request.headers.authorization && !request.headers.origin && !request.headers["x-corptie-relay-cloud-device-id"];
  }

  upgrade(request, socket, head) {
    const match = /^\/client\/v1\/hosts\/([a-f0-9-]{36})\/api\/session-sync$/.exec(request.url);
    if (!match) {
      if (request.headers["x-corptie-host-key"]) {
        try { this.trackDelegated(request, socket); }
        catch (error) {
          logError("session-sync.delegated", error.code ?? "HOST_ACCESS_DENIED", { stage: "upgrade" });
          return socket.destroy();
        }
      }
      return this.sessionSync.upgrade(request, socket, head);
    }
    if (request.headers.origin || hasSessionRequestHeaders(request) || request.headers["x-corptie-host-key"]) return socket.destroy();
    this.hostRelay.proxy(request, socket, match[1], sessionSyncPath, () => this.authenticateRequest(request), head)
      .catch(error => {
        logError("session-sync.relay", error.code ?? "HOST_CONNECTION_LOST", { stage: "upgrade" });
        socket.destroy();
      });
  }

  trackDelegated(request, emitter) {
    this.authenticateRequest(request);
    const grant = this.hostRelay.delegatedGrant(request.headers);
    this.hostRelay.track(grant.gatewayId, grant.deviceId, () => emitter.destroy(), emitter);
  }

  async handle(request, response) {
    if (this.maintenance && !this.maintenance.admit(request, response)) {
      return sendClientReply(response, 503, { code: "BACKEND_MAINTENANCE", retryable: true });
    }
    let worktreeDiagnosticAllowed = false;
    let routeOwner = null;
    let integrationOwner = false;
    const reply = (response,status,value) => sendClientReply(response,status,
      routeOwner && value && typeof value === 'object' && !Array.isArray(value)
        ? {...value,logicalSessionId:routeOwner.logicalSessionId,
          parentLogicalSessionId:integrationOwner ? routeOwner.logicalSessionId : routeOwner.parentLogicalSessionId,
          ...(value.checklist ? {checklist:{...value.checklist,logicalSessionId:routeOwner.logicalSessionId}} : {})} : value);
    const body = async (request,maxBytes) => {
      const input = await readClientBody(request,maxBytes);
      if (routeOwner && input?.parentLogicalSessionId !== undefined) {
        if (input.parentLogicalSessionId !== routeOwner.parentLogicalSessionId || !routeOwner.parentWorkerSessionId)
          throw deviceError('SESSION_PARENT_SCOPE_MISMATCH',403);
        const {parentLogicalSessionId,...rest} = input;
        return {...rest,parentWorkerSessionId:routeOwner.parentWorkerSessionId};
      }
      return input;
    };
    try {
      if (request.headers.origin || hasSessionRequestHeaders(request)) {
        throw deviceError("REQUEST_NOT_ALLOWED", 403);
      }
      if (this.windowsCloudPeers && request.headers["x-corptie-relay-cloud-device-id"] !== undefined)
        this.authenticateRequest(request);
      const url = new URL(request.url, "https://client.invalid");
      const ownerResourceRoute = /^\/client\/v1\/sessions\/([^/]+)\/(integration-(?:acceptance(?:-intents|-confirmations)?|snapshots)|child-deliver(?:y|ies)|child-acceptance-intents|child-acceptance-confirmations|execution-checklist|verification-budgets(?:\/[^/]+\/(?:extend|stop))?)$/.exec(url.pathname);
      if (ownerResourceRoute) {
        this.authenticateRequest(request);
        integrationOwner = ownerResourceRoute[2].startsWith('integration-');
        routeOwner = await requireSessionOwner(this.readAPI?.store ?? this.sessionAPI.store,decode(ownerResourceRoute[1],'INVALID_SESSION_ID'));
        if (!routeOwner.workerSessionId) throw deviceError('SESSION_RESOURCE_FLOW_REQUIRED',409);
        url.pathname = `/client/v1/worker-sessions/${encodeURIComponent(routeOwner.workerSessionId)}/${ownerResourceRoute[2]}`;
      }
      const path = url.pathname;
      if (request.headers["x-corptie-host-key"] !== undefined) {
        this.trackDelegated(request, response);
        response.setHeader("X-Corptie-Device-Icon", await localDeviceIcon);
      }
      if (path === "/client/v1/host-grants/owner-endpoint" && request.method === "GET" && this.localGrantChannel(request)) {
        return reply(response, 200, await this.hostRelay.ownerInfo());
      }
      const destination = /^\/client\/v1\/hosts\/([a-f0-9-]{36})\/api(\/client\/.*)$/.exec(path);
      if (destination) {
        const target = destination[2] + url.search;
        if (!workspacePath(request.method, target, this.authenticateRequest(request).desktopOwner === true)) throw deviceError("HOST_OPERATION_UNAVAILABLE", 403);
        return await this.hostRelay.proxy(request, response, destination[1], target, () => this.authenticateRequest(request));
      }
      const search = path === "/client/v1/search";
      const resource = /^\/client\/v1\/resources(?:\/([^/]+)(?:\/(read|commands))?)?$/.exec(path);
      const eventV2 = path === "/client/v2/events";
      const inventory = /^\/client\/v1\/(projects|worker-sessions|sessions)$/.exec(path);
      const taskHierarchy = /^\/client\/v1\/projects\/([^/]+)\/worker-session-hierarchy$/.exec(path);
      const sessionHierarchy = /^\/client\/v1\/projects\/([^/]+)\/session-hierarchy$/.exec(path);
      const sessionArtifacts = /^\/client\/v1\/(?:worker-sessions|sessions)\/[^/]+\/artifacts(?:\/[^/]+\/publish)?$/.test(path);
      const projectWorkerSessions = /^\/client\/v1\/projects\/([^/]+)\/worker-sessions$/.exec(path);
      const discussion = /^\/client\/v1\/projects\/([^/]+)\/discussion$/.exec(path);
      const deletionOperation = /^\/client\/v1\/worker-session-deletion-operations\/([^/]+)$/.exec(path);
      const workerSessionEntity = /^\/client\/v1\/worker-sessions\/([^/]+)\/(management|deletion|update|archive|restart|delete)$/.exec(path);
      const projectEntity = /^\/client\/v1\/projects\/([^/]+)\/(management|update|delete|local-state|repair-local-state)$/.exec(path);
      const projectAvatar = /^\/client\/v1\/projects\/([^/]+)\/avatar$/.exec(path);
      const control = /^\/client\/v1\/control\/(automations|agents|skills|repositories)$/.exec(path);
      const repository = /^\/client\/v1\/control\/repositories\/([^/]+)$/.exec(path);
      const worktreeRepositories = path === "/client/v1/worktrees/repositories";
      const worktreeDiff = /^\/client\/v1\/worktrees\/repositories\/([^/]+)\/worktrees\/([^/]+)\/diff$/.exec(path);
      const worktreeRepository = /^\/client\/v1\/worktrees\/repositories\/([^/]+)$/.exec(path);
      const worktreeLocalState = /^\/client\/v1\/worktrees\/repositories\/([^/]+)\/worktrees\/([^/]+)\/local-state$/.exec(path);
      const worktreePushStatus = /^\/client\/v1\/worktrees\/repositories\/([^/]+)\/worktrees\/([^/]+)\/github-push-status$/.exec(path);
      const worktreeDelete = /^\/client\/v1\/worktrees\/repositories\/([^/]+)\/worktrees\/([^/]+)\/delete$/.exec(path);
      const worktreeWorkspaceAction = /^\/client\/v1\/worktrees\/repositories\/([^/]+)\/workspaces\/([^/]+)\/actions\/([^/]+)$/.exec(path);
      const worktreeService = /^\/client\/v1\/worktrees\/repositories\/([^/]+)\/development-service$/.exec(path);
      const worktreeServiceAction = /^\/client\/v1\/worktrees\/repositories\/([^/]+)\/development-service\/actions\/([^/]+)$/.exec(path);
      const worktreePlan = /^\/client\/v1\/worktrees\/repositories\/([^/]+)\/integration-plans$/.exec(path);
      const worktreeBranches = /^\/client\/v1\/worktrees\/repositories\/([^/]+)\/branches$/.exec(path);
      const worktreeCandidate = /^\/client\/v1\/worktrees\/repositories\/([^/]+)\/integration-candidates$/.exec(path);
      const worktreeRepositoryJobs = /^\/client\/v1\/worktrees\/repositories\/([^/]+)\/integration-jobs$/.exec(path);
      const worktreeJob = /^\/client\/v1\/worktrees\/jobs\/([^/]+)$/.exec(path);
      const worktreeJobAction = /^\/client\/v1\/worktrees\/jobs\/([^/]+)\/actions\/([^/]+)$/.exec(path);
      const conversation = /^\/client\/v1\/sessions\/([^/]+)\/(fork|messages|workspace-history|message-deliveries|quick-messages|stop|capabilities|composer|conversation-commands|worker-sessions|session-startup|read-receipt|images|audio|resources|workspace-files|usage|approval|user-input|collaboration-confirmation)$/.exec(path);
      const commandReceipt = /^\/client\/v1\/commands\/([A-Za-z0-9_-]{8,128})$/.exec(path);
      const checklistRead=/^\/client\/v1\/worker-sessions\/[^/]+\/execution-checklist$/.test(path)&&request.method==='GET';
      if(checklistRead&&[...url.searchParams.keys()].some(key=>key!=='planId'))throw deviceError('REQUEST_NOT_ALLOWED',403);
      const progressRead = /^\/client\/v1\/sessions\/[^/]+\/coordination-progress\/[^/]+$/.test(path) && request.method === "GET";
      if(progressRead && [...url.searchParams.keys()].some(key=>!["offset","assignment"].includes(key))) throw deviceError("REQUEST_NOT_ALLOWED",403);
      const verificationRead = /^\/client\/v1\/worker-sessions\/[^/]+\/verification-budgets$/.test(path) && request.method === 'GET';
      if (verificationRead && [...url.searchParams.keys()].some(key => !['instructionId','before'].includes(key))) throw deviceError('REQUEST_NOT_ALLOWED',403);
      const queue = /^\/client\/v1\/sessions\/([^/]+)\/message-queue$/.exec(path);
      const queueCursor = queue && request.method === "GET" && [...url.searchParams.keys()].length === 1 && url.searchParams.has("after");
      const composerCatalog = conversation?.[2] === "composer" && request.method === "GET"
        && url.searchParams.size === 1 && url.searchParams.has("providerId");
      const syncReceipt = commandReceipt && request.method === "GET" && url.search === "?protocol=session-sync-v1";
      const collaborationOverview = path === "/client/v1/local-collaboration" && request.method === "GET";
      const localSession = /^\/client\/v1\/sessions\/([^/]+)\/(local-collaboration|workspace-recovery)$/.exec(path);
      const historyQuery = request.method === "GET" && /^\/client\/v1\/control\/automations\/[^/]+$/.test(path)
        && url.searchParams.size === 1 && /^[A-Za-z0-9:_-]{1,512}$/.test(url.searchParams.get("beforeRun") ?? "");
      if (url.search && !collaborationOverview && !(localSession && request.method === "GET") && !historyQuery && !composerCatalog && !queueCursor && !syncReceipt && !verificationRead && !checklistRead && !progressRead && !resource && !search && !inventory && !taskHierarchy && !sessionHierarchy && !sessionArtifacts && !control && !eventV2 && !worktreeRepository
          && !(worktreeDiff && request.method === "GET" && url.searchParams.size === 1 && url.searchParams.has("path"))
          && !(worktreeBranches && request.method === "GET" && [...url.searchParams.keys()].length === 1 && url.searchParams.has("comparisonTarget"))
          && !/^\/client\/v1\/worker-sessions\/[^/]+\/child-deliver(?:y|ies)$/.test(path)
          && !(projectWorkerSessions && request.method === "GET")
          && !(path === "/client/v1/settings/memory" && request.method === "GET")
          && !(path === "/client/v1/provider-settings/task-creation" && request.method === "GET")
          && !(["fork", "messages", "workspace-history", "worker-sessions", "session-startup", "images", "audio", "resources", "usage"].includes(conversation?.[2]) && request.method === "GET")) {
        throw deviceError("REQUEST_NOT_ALLOWED", 403);
      }
      if (request.method === "POST" && path === "/client/v1/pairing/claim") {
        return reply(response, 200, this.authority.claim(await body(request)));
      }
      if (request.method === "POST" && path === "/client/v1/pairing/exchange") {
        return reply(response, 200, await this.authority.exchange(await body(request)));
      }
      if (request.method === "POST" && path === "/client/v1/auth/refresh") {
        return reply(response, 200, await this.authority.refresh(await body(request)));
      }
      if (path === "/client/v1/host-grants/release") {
        if (request.method !== "POST" || request.socket.encrypted ||
            !["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(request.socket.remoteAddress)
            || request.headers.authorization || request.headers["x-corptie-relay-cloud-device-id"]) {
          throw deviceError("HOST_LOCAL_CHANNEL_REQUIRED", 403);
        }
        const input = await body(request, 16384);
        const result = await this.hostRelay.target("release", input);
        return reply(response, 200, result);
      }
      const identity = this.authenticateRequest(request);
      if (collaborationOverview) {
        if (!identity.desktopOwner || !this.sessionAPI?.inspector || request.headers["x-corptie-host-key"] !== undefined)
          throw deviceError("LOCAL_USER_REQUIRED",403);
        if (url.searchParams.size !== new Set(url.searchParams.keys()).size) throw deviceError("INVALID_QUERY",400);
        return reply(response,200,await desktopCollaboration({api:this.sessionAPI,authenticate:()=>this.authenticateRequest(request),
          input:Object.fromEntries(url.searchParams)}));
      }
      if (localSession) {
        if (!identity.desktopOwner || !this.sessionAPI?.inspector) throw deviceError("LOCAL_USER_REQUIRED",403);
        if (!["GET","POST"].includes(request.method)) throw deviceError("REQUEST_NOT_ALLOWED",405);
        const write = request.method === "POST";
        if (url.searchParams.size !== new Set(url.searchParams.keys()).size) throw deviceError("INVALID_QUERY",400);
        const input = write ? await body(request,4096) : Object.fromEntries(url.searchParams);
        const operation = localSession[2]==="workspace-recovery" ? this.desktopWorkspaceRecovery : localCollaboration;
        if (!operation || (localSession[2]==="workspace-recovery" && request.headers["x-corptie-host-key"] !== undefined))
          throw deviceError("CAPABILITY_UNAVAILABLE",403);
        return reply(response,200,await operation({api:this.sessionAPI, authenticate:() => this.authenticateRequest(request),
          runtimeId:decode(localSession[1],"INVALID_SESSION_ID"), write, input, writable:this.resourceWritesAllowed === true}));
      }
      if (path === "/client/v1/device-identity" && request.method === "POST") {
        const { pairedDeviceId, ...proof } = await body(request);
        const deviceId = this.authenticateRequest(request).deviceId;
        const result = await this.authority.bindDeviceKey(deviceId, proof, request.headers["x-corptie-device-icon"]);
        // Only verified routes share device-level preferences.
        const sameDevice = pairedDeviceId === undefined ? {} : {
          sameDevice: this.authority.sameActiveDevice(deviceId, pairedDeviceId)
        };
        return reply(response, 200, { ...result, ...sameDevice, deviceIcon: await localDeviceIcon });
      }
      if (path === "/client/v1/hosts" && request.method === "GET") {
        const hosts = (await this.hostRelay.directory(identity.deviceId)).map(({ hostId, name, scope, principalId, connectionId, hostIdentity, deviceIcon }) => ({
          hostId, name, scope, principalId, deviceIcon, ...(identity.deviceId === identity.serverId ? { connectionId, hostIdentity } : {})
        }));
        return reply(response, 200, { schemaVersion: 1, gatewayId: identity.serverId, deviceIcon: await localDeviceIcon, hosts });
      }
      const settings = /^\/client\/v1\/settings\/((?:roles|proxy|gateway|mcps|memory|memory-jobs|local)(?:\/[^/]+){0,3})$/.exec(path);
      if (settings && this.sessionAPI?.managementSettings) {
        const service = this.sessionAPI.managementSettings;
        if (identity.sshWorkspace || identity.deviceId === "cloud-relay-connector") throw deviceError("HOST_ACCESS_DENIED", 403);
        const revalidate = () => {
          const fresh = this.authenticateRequest(request);
          if (fresh.deviceId !== identity.deviceId || fresh.desktopOwner !== identity.desktopOwner ||
              fresh.pairedDevice !== identity.pairedDevice || fresh.cloudWorkspace !== identity.cloudWorkspace ||
              fresh.sshWorkspace !== identity.sshWorkspace || fresh.serverId !== identity.serverId)
            throw deviceError("DEVICE_AUTH_CHANGED", 403);
        };
        const route = settings[1].split("/").map(part => decode(part, "INVALID_SETTINGS_INPUT"));
        const localMemory = identity.desktopOwner === true && !identity.pairedDevice && !identity.cloudWorkspace &&
          !identity.sshWorkspace && request.headers["x-corptie-host-key"] === undefined;
        let value;
        if (request.method === "GET") {
          value = await service.read(route, url.searchParams, localMemory);
        } else if (request.method === "POST") {
          if (!this.resourceWritesAllowed) throw deviceError("CAPABILITY_UNAVAILABLE", 403);
          const input = await body(request, 256 * 1024);
          revalidate();
          value = await service.write(route, input, identity.deviceId, revalidate, localMemory);
        } else throw deviceError("REQUEST_NOT_ALLOWED", 405);
        revalidate();
        return reply(response, 200, { schemaVersion: 1, value });
      }
      if (path === "/client/v1/settings/project-directories" && this.sessionAPI?.store) {
        const store = this.sessionAPI.store;
        if (request.method === "GET") return reply(response, 200, { schemaVersion: 1, roots: await projectDirectoryRoots(store, identity) });
        if (request.method !== "POST") throw deviceError("REQUEST_NOT_ALLOWED", 405);
        if (!this.resourceWritesAllowed) throw deviceError("CAPABILITY_UNAVAILABLE", 403);
        const input = await body(request, 32768);
        const roots = await saveProjectDirectoryRoots(store, input.roots, () => this.authenticateRequest(request));
        return reply(response, 200, { schemaVersion: 1, roots });
      }
      if (path === "/client/v1/projects/browse-directory" && request.method === "POST" && this.sessionAPI) {
        const input = await body(request, 8192);
        const listing = await browseProjectDirectory(input.path, this.sessionAPI.store, identity,
          { checkProjectRoot: input.checkProjectRoot === true });
        this.authenticateRequest(request);
        return reply(response, 200, listing);
      }
      if (await handleSessionArtifactHttp({ request, response, url, prefix: '/client/v1',
        service: this.sessionAPI?.inspector?.artifacts, actorId: `device:${identity.deviceId}`,
        writesAllowed: this.resourceWritesAllowed, readJson: body, sendJson: reply,
        revalidate: () => { if (this.authenticateRequest(request).deviceId !== identity.deviceId) throw deviceError('DEVICE_AUTH_CHANGED', 403); }
      })) return;
      const cleanupRoute = /^\/client\/v1\/session-cleanups(?:\/([A-Za-z0-9_-]+))?$/.exec(path);
      if (cleanupRoute) {
        const cleanup = this.sessionAPI?.entityCommands?.sessionCleanup;
        if (!this.resourceWritesAllowed || !cleanup || (identity.sshWorkspace && !identity.workspaceOwner) || identity.deviceId === "cloud-relay-connector")
          throw deviceError("CAPABILITY_UNAVAILABLE",403);
        const id = cleanupRoute[1];
        const action = ["preview","notices","protection"].includes(id) ? id : id ? "status" : "submit";
        if (request.method !== (action === "status" ? "GET" : "POST")) throw deviceError("REQUEST_NOT_ALLOWED",405);
        const authenticate = () => {
          if (!this.resourceWritesAllowed || this.authenticateRequest(request).deviceId !== identity.deviceId)
            throw deviceError("DEVICE_AUTH_CHANGED",403);
        };
        const result = await cleanup.handle(action,action === "status" ? id : await body(request,256*1024),
          pairedDeviceActor(identity),authenticate);
        authenticate();
        return reply(response,action === "submit" ? 202 : 200,result);
      }
      const ownerCommand = /^\/client\/v1\/sessions\/([^/]+)\/(management|deletion|update|archive|delete|startup-recovery)$/.exec(path);
      if (ownerCommand && this.sessionAPI) {
        const id = decode(ownerCommand[1], 'INVALID_SESSION_ID');
        if (ownerCommand[2] === 'startup-recovery') {
          const retry = request.method === 'POST';
          if (!retry && request.method !== 'GET') throw deviceError('REQUEST_NOT_ALLOWED',405);
          if (url.searchParams.size) throw deviceError('INVALID_QUERY',400);
          if (retry && !this.resourceWritesAllowed) throw deviceError('CAPABILITY_UNAVAILABLE',403);
          const input = retry ? await body(request,2048) : null;
          if (retry && (!input || Object.keys(input).length !== 1 || typeof input.startupOperationId !== 'string'
              || !input.startupOperationId.trim() || input.startupOperationId.length > 200)) throw deviceError('INVALID_INPUT',400);
          // Resolve both ends from the signed-in device's creation receipt.
          const owner = await requireSessionOwner(this.sessionAPI.store,id,{recoveryDeviceId:identity.deviceId});
          if (!owner.workerSessionId || !owner.recoverySourceId) throw deviceError('SESSION_RECOVERY_FORBIDDEN',403);
          if (!this.sessionAPI.taskCreation?.startup) throw deviceError('CAPABILITY_UNSUPPORTED',409);
          if (this.authenticateRequest(request).deviceId !== identity.deviceId) throw deviceError('DEVICE_AUTH_CHANGED',403);
          const result = await this.sessionAPI.taskCreation.startup(owner.recoverySourceId,owner.workerSessionId,input?.startupOperationId ?? null);
          if (this.authenticateRequest(request).deviceId !== identity.deviceId) throw deviceError('DEVICE_AUTH_CHANGED',403);
          return reply(response,200,{...result,logicalSessionId:id,parentLogicalSessionId:owner.parentLogicalSessionId});
        }
        if (request.method === 'GET' && ownerCommand[2] === 'deletion') {
          const owner = await requireSessionOwner(this.sessionAPI.store,id);
          if (!owner.workerSessionId) throw deviceError('SESSION_DELETION_FLOW_REQUIRED',409);
          const plan = await clientWorkerSessionDeletionPlan(this.sessionAPI,identity,owner.workerSessionId);
          if (this.authenticateRequest(request).deviceId !== identity.deviceId) throw deviceError('DEVICE_AUTH_CHANGED',403);
          return reply(response,200,{...plan,logicalSessionId:id});
        }
        if (request.method === 'GET' && ownerCommand[2] === 'management') {
          const owner = await requireSessionOwner(this.sessionAPI.store,id,{management:true});
          if (this.authenticateRequest(request).deviceId !== identity.deviceId) throw deviceError('DEVICE_AUTH_CHANGED',403);
          return reply(response,200,presentSessionManagement(owner));
        }
        if (request.method !== 'POST' || ownerCommand[2] === 'management') throw deviceError('REQUEST_NOT_ALLOWED',405);
        if (!this.resourceWritesAllowed) throw deviceError('CAPABILITY_UNAVAILABLE',403);
        const input = await body(request,64*1024);
        return reply(response,202,await clientSessionOwnershipCommand(this.sessionAPI,identity,id,ownerCommand[2],input,() => this.authenticateRequest(request)));
      }
      const verification = /^\/client\/v1\/worker-sessions\/([^/]+)\/verification-budgets(?:\/([^/]+)\/(extend|stop))?$/.exec(path);
      const verificationDefaults = path === "/client/v1/settings/verification-budget";
      const creationDefaults = path === "/client/v1/provider-settings/task-creation";
      const foundation = path === "/client/v1/provider-settings/foundation-model";
      if (creationDefaults || foundation || verificationDefaults) {
        const service = creationDefaults ? this.sessionAPI?.providerSettings :
          foundation ? this.sessionAPI?.foundationSettings : this.verificationBudgetService;
        if (!service) throw deviceError("ROUTE_NOT_AVAILABLE", 404);
        const serverId = this.authority.state.serverId;
        const readOnly = !this.resourceWritesAllowed || service.readOnly === true;
        const canEditAPI = !!(identity.desktopOwner || identity.pairedDevice || identity.workspaceOwner);
        const revalidate = () => {
          const current = this.authenticateRequest(request);
          if (identity.deviceId === "cloud-relay-connector" || current.deviceId !== identity.deviceId ||
              serverId !== this.authority.state.serverId || current.workspaceOwner !== identity.workspaceOwner) {
            throw deviceError("DEVICE_AUTH_CHANGED", 403);
          }
          if (this.sessionAPI?.settingsReady?.() === false) throw deviceError("SETTINGS_UNAVAILABLE", 503);
          return current;
        };
        revalidate();
        let result;
        if (request.method === "GET") {
          if (creationDefaults) {
            const providerId = url.searchParams.get("providerId");
            if (url.searchParams.size > (providerId === null ? 0 : 1)) throw deviceError("INVALID_QUERY", 400);
            if (providerId !== null && (!providerId.trim() || providerId.length > 512)) throw deviceError("INVALID_PROVIDER_ID", 400);
            result = await service.read(providerId);
          } else result = foundation ? service.read(canEditAPI) : await service.defaults();
        } else if (request.method === (verificationDefaults ? "POST" : "PUT")) {
          if (readOnly) throw deviceError("CAPABILITY_UNAVAILABLE", 403);
          const input = await body(request, 64 * 1024);
          if (input?.serverId !== serverId) throw deviceError("SETTINGS_TARGET_CHANGED", 409);
          const { serverId: target, ...data } = input;
          revalidate();
          if (verificationDefaults) {
            const { enabled, limit, before } = data;
            if (typeof enabled !== "boolean" || !Number.isInteger(limit) || typeof before?.enabled !== "boolean"
                || !Number.isInteger(before.limit) || Object.keys(before).length !== 2 || Object.keys(data).length !== 3) {
              throw deviceError("VERIFICATION_POLICY_INVALID", 400);
            }
            result = await service.setDefault(limit, { enabled, before });
          } else result = foundation ? await service.save(data, canEditAPI, revalidate) : await service.save(data, revalidate);
        } else throw deviceError("REQUEST_NOT_ALLOWED", 405);
        revalidate();
        return reply(response, 200, { ...result, serverId, readOnly });
      }
      if (verification && this.verificationBudgetService) {
        const service = this.verificationBudgetService;
        const workerSessionId = decode(verification[1], "INVALID_TASK_ID");
        if (!await service.store.getWorkerSession(workerSessionId)) throw deviceError("TASK_NOT_FOUND", 404);
        if(request.method==='GET' && url.searchParams.has('instructionId'))return reply(response,200,await service.records(workerSessionId,url.searchParams.get('instructionId'),url.searchParams.get('before')));
        if (request.method === "GET") return reply(response, 200, { budgets: await service.list(workerSessionId) });
        if (request.method !== "POST") throw deviceError("REQUEST_NOT_ALLOWED", 405);
        if (!this.resourceWritesAllowed) throw deviceError("CAPABILITY_UNAVAILABLE", 403);
        const input = await body(request);
        if (this.authenticateRequest(request).deviceId !== identity.deviceId) throw deviceError("DEVICE_AUTH_CHANGED", 403);
        if (!verification[2] || !verification[3]) throw deviceError("VERIFICATION_ACTION_INVALID", 400);
        if (verification[3] === "extend" && (typeof input.requestId !== "string" || !input.requestId.trim() || input.requestId.length > 200)) throw deviceError("VERIFICATION_ID_INVALID", 400);
        const id = decode(verification[2], "INVALID_INSTRUCTION_ID");
        try {
          const budget = await (verification[3] === "extend" ? service.extend(workerSessionId,id,{...input,requestId:`${identity.deviceId}:${input.requestId}`}) : service.stop(workerSessionId,id));
          if(budget.resumeRequested)await service.resumeBudget(id);
          return reply(response,200,{budget: await service.read(id)});
        }
        catch (error) { throw deviceError(error.code ?? "VERIFICATION_FAILED", error.statusCode ?? 500); }
      }
      const deliveryAPI=this.sessionAPI?.entityCommands?.childDelivery;
      if(await handleChildTaskDeliveryHttp({request,response,url,prefix:"/client/v1",
        service:deliveryAPI?.service(),completion:deliveryAPI?.completion(),actor:{type:"user",id:`user:paired-device:${identity.deviceId}`},
        writesAllowed:this.resourceWritesAllowed,
        revalidate:()=>{if(this.authenticateRequest(request).deviceId!==identity.deviceId) throw deviceError("DEVICE_AUTH_CHANGED",403);},
        readJson:body,sendJson:reply})) return;
      const userApproval = path.match(/^\/client\/v1\/worker-sessions\/([^/]+)\/integration-acceptance-(intents|confirmations)$/);
      if(userApproval && this.readAPI?.store) {
        if(request.method!=="POST") throw deviceError("REQUEST_NOT_ALLOWED",405);
        if(!this.worktreeAPI) throw deviceError("CAPABILITY_UNAVAILABLE",403);
        const workerSessionId=decode(userApproval[1],"INVALID_TASK_ID"), input=await body(request);
        const service=new TaskIntegrationAcceptanceService({store:this.readAPI.store});
        const user={type:"user",id:`user:device:${identity.deviceId}`};
        const options={revalidate:()=>{if(this.authenticateRequest(request).deviceId!==identity.deviceId) throw deviceError("DEVICE_AUTH_CHANGED",403);}};
        return reply(response,200,userApproval[2]==="intents"
          ? await service.prepareUserApproval(workerSessionId,input,user,options)
          : await service.confirmUserApproval(workerSessionId,input,user,options));
      }
      const integration = path.match(/^\/client\/v1\/worker-sessions\/([^/]+)\/integration-(snapshots|acceptance)$/);
      if(integration && this.readAPI?.store) {
        const service=new TaskIntegrationAcceptanceService({store:this.readAPI.store}),workerSessionId=decode(integration[1],"INVALID_TASK_ID");
        if(request.method==="GET" && integration[2]==="acceptance") return reply(response,200,await service.readStatus(workerSessionId));
        if(request.method==="POST" && integration[2]==="snapshots") {
          const input=await body(request);this.authenticateRequest(request);
          return reply(response,201,await service.captureSnapshot(workerSessionId,input,{revalidate:()=>{
            const current=this.authenticateRequest(request);
            if(current.deviceId!==identity.deviceId) throw deviceError("DEVICE_AUTH_CHANGED",403);
          }}));
        }
        throw deviceError("REQUEST_NOT_ALLOWED",405);
      }
      if (sessionHierarchy && this.readAPI) {
        if (request.method !== 'GET') throw deviceError('REQUEST_NOT_ALLOWED', 405);
        return reply(response, 200, await this.readAPI.store.readOwnedSessionHierarchyPage(
          decode(sessionHierarchy[1], 'INVALID_PROJECT_ID'), [...url.searchParams]));
      }
      if (taskHierarchy && this.readAPI) {
        if (request.method !== "GET") throw deviceError("REQUEST_NOT_ALLOWED", 405);
        return reply(response, 200, await this.readAPI.store.readEntityWorkerSessionHierarchyPage(decode(taskHierarchy[1], "INVALID_PROJECT_ID"), [...url.searchParams]));
      }
      if (resource && this.resourceAPI) {
        const resourceIdentity = { ...identity, revalidate: () => {
          const current = this.authenticateRequest(request);
          if (current.deviceId !== identity.deviceId) throw deviceError("DEVICE_AUTH_CHANGED", 403);
        } };
        const id = resource[1] ? decode(resource[1], "INVALID_RESOURCE_ID") : null;
        if (id === "projects" && !resource[2] && request.method === "GET") return reply(response, 200, await this.resourceAPI.projects(url.searchParams));
        if (!id && request.method === "GET") return reply(response, 200, await this.resourceAPI.list(url.searchParams));
        if (!id && request.method === "POST") return reply(response, 201, await this.resourceAPI.create(resourceIdentity, await body(request, 262144)));
        if (id && !resource[2] && request.method === "GET") return reply(response, 200, await this.resourceAPI.detail(identity, id, url.searchParams.has("version") ? Number(url.searchParams.get("version")) : null, url.searchParams));
        if (id && resource[2] === "read" && request.method === "GET") return reply(response, 200, await this.resourceAPI.read(resourceIdentity, id, url.searchParams));
        if (id && resource[2] === "commands" && request.method === "POST") {
          const input = await body(request, 262144);
          this.authenticateRequest(request);
          return reply(response, 200, await this.resourceAPI.command(resourceIdentity, id, input));
        }
        throw deviceError("RESOURCE_ROUTE_NOT_AVAILABLE", 405);
      }
      const detailRoute = /^\/client\/v1\/sessions\/([^/]+)\/detail(?:\/|$)/.exec(path);
      if (detailRoute && this.sessionAPI?.inspector) {
        const store = this.sessionAPI.inspector.store;
        const id = decode(detailRoute[1], "INVALID_SESSION_ID");
        return await withDetailScope(store, id, store && detailServiceFor(store).coordinationState,
          () => this.handleSessionDetail(request, response, url, identity), /\/detail\/(actions|receipts\/[^/]+)$/.test(path));
      }
      const checklist=/^\/client\/v1\/worker-sessions\/([^/]+)\/execution-checklist$/.exec(path);
      if(checklist&&this.executionChecklists){
        const workerSessionId=decode(checklist[1],'INVALID_TASK_ID');await this.sessionAPI.workerSessionManagement(identity,workerSessionId);
        if(request.method==='GET')return reply(response,200,{checklist:await this.executionChecklists.display(await this.executionChecklists.read(workerSessionId,url.searchParams.has('planId')?{planId:url.searchParams.get('planId')}:{})),writesAllowed:this.resourceWritesAllowed});
        if(request.method!=='POST'||!this.resourceWritesAllowed)throw deviceError('CAPABILITY_UNAVAILABLE',403);
        const input=await body(request);if(this.authenticateRequest(request).deviceId!==identity.deviceId)throw deviceError('DEVICE_AUTH_CHANGED',403);
        const result = await (['pause','resume'].includes(input.action)?this.executionChecklists.control(workerSessionId,input,{authenticated:true}):this.executionChecklists.mutate(workerSessionId,input));
        return reply(response,200,{...result,checklist:await this.executionChecklists.display(result.checklist)});
      }
      const history = /^\/client\/v1\/sessions\/([^/]+)\/coordination-history$/.exec(path);
      if (history && request.method === "GET" && this.sessionAPI?.inspector) {
        const scope = await this.sessionAPI.inspector.readScope(decode(history[1], "INVALID_SESSION_ID"), identity);
        const service = new AsyncCoordinationProgressService({ store: this.sessionAPI.messageStore ?? this.sessionAPI.inspector.store });
        return reply(response, 200, await service.history(scope.sessionId));
      }
      const progress=/^\/client\/v1\/sessions\/([^/]+)\/coordination-progress\/([^/]+)$/.exec(path);
      if(progress&&request.method==='GET'&&this.sessionAPI?.inspector){
        const id=decode(progress[1],'INVALID_SESSION_ID');await this.sessionAPI.inspector.readScope(id,identity);
        const service=new AsyncCoordinationProgressService({store:this.sessionAPI.messageStore ?? this.sessionAPI.inspector.store}),batch=decode(progress[2],'INVALID_BATCH_ID'),offset=Number(url.searchParams.get('offset')??0);
        return reply(response,200,await (url.searchParams.has('assignment')?service.report(id,batch,url.searchParams.get('assignment'),offset):service.page(id,batch,offset)));
      }
      this.sockets.set(request.socket, identity.deviceId);
      const preparationRoute = /^\/client\/v1\/sessions\/([^/]+)\/preparation(?:\/([^/]+)\/cancel)?$/.exec(path);
      if (preparationRoute && this.sessionAPI) {
        if (!(["GET", "POST"].includes(request.method))
            || preparationRoute[2] && request.method !== "POST") throw deviceError("REQUEST_NOT_ALLOWED", 405);
        const input = request.method === "POST" ? await body(request, 1024) : {};
        if (!input || typeof input !== "object" || Array.isArray(input) || Object.keys(input).length) {
          throw deviceError("REQUEST_NOT_ALLOWED", 400);
        }
        const id = decode(preparationRoute[1], "INVALID_SESSION_ID");
        const attempt = preparationRoute[2] ? decode(preparationRoute[2], "INVALID_ATTEMPT_ID") : null;
        const result = await this.sessionAPI.preparation(this.authenticateRequest(request), id,
          attempt ? "cancel" : request.method === "POST" ? "start" : "current", attempt,
          () => this.authenticateRequest(request));
        return reply(response, request.method === "POST" && !attempt ? 202 : 200, result);
      }
      const engineSettings = this.sessionAPI?.engineSettings;
      if (engineSettings && path.startsWith("/client/v1/provider-settings/") && !url.search) {
        const serverId = this.authority.state.serverId;
        const revalidate = () => {
          const current = this.authenticateRequest(request);
          if (serverId !== this.authority.state.serverId || current.deviceId !== identity.deviceId) throw deviceError("DEVICE_AUTH_REQUIRED", 401);
        };
        let result;
        const usage = /^\/client\/v1\/provider-settings\/token-usage\/(1|7|30)$/.exec(path);
        if (usage) {
          if (request.method !== "GET") throw deviceError("REQUEST_NOT_ALLOWED", 405);
          if (!identity.desktopOwner && !identity.pairedDevice && !identity.sshWorkspace)
            throw deviceError("HOST_ACCESS_DENIED", 403);
          const controller = new AbortController();
          const cancel = () => controller.abort();
          response.once("close", cancel);
          try {
            // Superseded requests leave the queue. A bounded query already in
            // SQLite can finish without tearing down the shared read worker.
            const report = await this.sessionAPI.store.query("readTurnTokenReport", [Number(usage[1])],
              { signal: controller.signal, cancelQueuedOnly: true });
            if (controller.signal.aborted) return;
            result = { schemaVersion: 1, serverId, ...report };
          } finally {
            response.off("close", cancel);
          }
        } else if (path === "/client/v1/provider-settings/engines" && request.method === "GET") {
          result = await engineSettings.readEngines(serverId);
        } else if (path === "/client/v1/provider-settings/engines" && request.method === "PUT") {
          const input = await body(request, 16384);
          revalidate();
          result = await engineSettings.saveChanges(serverId, input, revalidate);
        } else if (path === "/client/v1/provider-settings/engines/programs" && request.method === "POST") {
          const input = await body(request, 8192);
          revalidate();
          result = await engineSettings.addProgram(serverId, input, revalidate);
        } else if (path === "/client/v1/provider-settings/quotas" && request.method === "GET") {
          result = await engineSettings.quotas(serverId);
        } else if (path === "/client/v1/provider-settings/quotas/refresh" && request.method === "POST") {
          const input = await body(request, 4096);
          revalidate();
          if (input?.serverId !== serverId) throw deviceError("ENGINE_CHANGED", 409);
          result = await engineSettings.quotas(serverId, true, input);
        }
        if (result) {
          revalidate();
          return reply(response, 200, result);
        }
      }
      // External tools are local UI side effects. This route is deliberately
      // absent from the workspace and Cloud relay allowlists.
      const localComparison=request.method==="POST" &&
        /^\/client\/v1\/sessions\/([^/]+)\/turns\/([^/]+)\/changes\/(compare-reviewed)$/.exec(path);
      if (localComparison && (!identity.desktopOwner || identity.sshWorkspace || identity.pairedDevice ||
          identity.cloudWorkspace || request.headers["x-corptie-host-key"]!==undefined))
        throw deviceError("LOCAL_USER_REQUIRED",403);
      const operation = localComparison || sessionOwnerRoute(request.method, path);
      if (operation && this.sessionAPI) {
        const [, session, resource, action] = operation;
        if (request.method === "POST" && !this.resourceWritesAllowed) throw deviceError("CAPABILITY_UNAVAILABLE", 403);
        const input = action === "withdraw" || action === "withdrawn" ? null : await body(request);
        const result = await this.sessionAPI.ownerOperation(identity, decode(session, "INVALID_SESSION_ID"),
          decode(resource, "INVALID_RESOURCE_ID"), action, input, () => this.authenticateRequest(request));
        return reply(response, 200, result);
      }
      const deleteMessage = /^\/client\/v1\/sessions\/([^/]+)\/messages\/([^/]+)$/.exec(path);
      if (deleteMessage && request.method === "DELETE" && this.sessionAPI) {
        if (!this.resourceWritesAllowed) throw deviceError("CAPABILITY_UNAVAILABLE", 403);
        return reply(response, 200, await this.sessionAPI.deleteMessage(identity,
          decode(deleteMessage[1], "INVALID_SESSION_ID"), decode(deleteMessage[2], "INVALID_MESSAGE_ID")));
      }
      if (queue && this.sessionAPI) {
        const id = decode(queue[1], "INVALID_SESSION_ID");
        const revalidate = () => {
          if (this.authenticateRequest(request).deviceId !== identity.deviceId) throw deviceError("DEVICE_AUTH_CHANGED", 403);
        };
        if (request.method === "GET") {
          const result = await this.sessionAPI.messageQueue(identity, id, url.searchParams.get("after"));
          revalidate();
          return reply(response, 200, result);
        }
        if (request.method === "POST")
          return reply(response, 200, await this.sessionAPI.setMessageQueuePaused(identity, id, await body(request,4096), revalidate));
      }
      const cancelQueued = /^\/client\/v1\/sessions\/([^/]+)\/cancel-queued-message$/.exec(path);
      if (cancelQueued && request.method === "POST" && this.sessionAPI) {
        const input = await body(request, 4096);
        return reply(response, 200, await this.sessionAPI.cancelQueuedMessage(
          identity, decode(cancelQueued[1], "INVALID_SESSION_ID"), input, () => {
            if (this.authenticateRequest(request).deviceId !== identity.deviceId) throw deviceError("DEVICE_AUTH_CHANGED", 403);
          }));
      }
      const imageUpload = /^\/client\/v1\/sessions\/([^/]+)\/image-uploads(?:\/([A-Za-z0-9_-]{8,128}))?$/.exec(path);
      if (imageUpload && this.sessionAPI?.imageUploads) {
        const sessionId = decode(imageUpload[1], "INVALID_SESSION_ID");
        const resolved = await this.sessionAPI.session(sessionId);
        if (!(await this.sessionAPI.capabilities(identity, sessionId)).imageUploads) throw deviceError("CAPABILITY_UNSUPPORTED", 409);
        if (request.method === "POST" && !imageUpload[2]) {
          const input = await body(request, 4096);
          return reply(response, 200, await this.sessionAPI.imageUploads.begin(this.authenticateRequest(request), resolved.sessionId, input));
        }
        if (request.method === "PUT" && imageUpload[2]) {
          const input = await body(request, 720 * 1024);
          return reply(response, 200, await this.sessionAPI.imageUploads.append(this.authenticateRequest(request), resolved.sessionId, imageUpload[2], input));
        }
        if (request.method === "DELETE" && imageUpload[2]) {
          await this.sessionAPI.imageUploads.remove(identity, resolved.sessionId, imageUpload[2]);
          return reply(response, 200, { schemaVersion: 1 });
        }
        if (request.method === "GET" && imageUpload[2]) return reply(response, 200, await this.sessionAPI.imageUploads.status(identity, resolved.sessionId, imageUpload[2]));
        throw deviceError("ROUTE_NOT_AVAILABLE", 404);
      }
      const inspector = /^\/client\/v1\/sessions\/([^/]+)\/inspector(?:\/(events|read|commands))?$/.exec(path);
      if (inspector && this.sessionAPI?.inspector) {
        const id = decode(inspector[1], "INVALID_SESSION_ID");
        const authenticate = () => this.authenticateRequest(request);
        await this.sessionAPI.inspector.readScope(id, identity);
        if (request.method === "GET" && inspector[2] === "events") {
          return this.inspectorEvents.attach(response, authenticate, id, request);
        }
        if (request.method === "GET" && !inspector[2]) {
          const result = await this.sessionAPI.inspector.snapshot(identity, id);
          authenticate(); return reply(response, 200, result);
        }
        if (request.method === "POST" && inspector[2] === "read") {
          const input = await body(request);
          const result = await this.sessionAPI.inspector.read(authenticate(), id, input.resource, input.parameters);
          authenticate(); return reply(response, 200, result);
        }
        if (request.method === "POST" && inspector[2] === "commands") {
          if (!this.resourceWritesAllowed) throw deviceError("CAPABILITY_UNAVAILABLE", 403);
          const input = await body(request, 12 * 1024 * 1024);
          const result = await this.sessionAPI.inspector.command(this.sessionAPI, authenticate(), id, input, authenticate);
          this.inspectorEvents.invalidate();
          return reply(response, 202, result);
        }
        throw deviceError("ROUTE_NOT_AVAILABLE", 404);
      }
      const chatAction = /^\/client\/v1\/chats\/([^/]+)\/(rename|delete)$/.exec(path);
      if (chatAction && request.method === "POST" && this.sessionAPI) {
        if (!this.resourceWritesAllowed) throw deviceError("CAPABILITY_UNAVAILABLE", 403);
        const input = await body(request);
        return reply(response, 200, await this.sessionAPI.manageChat(decode(chatAction[1], "INVALID_SESSION_ID"),
          chatAction[2], input, () => this.authenticateRequest(request)));
      }
      if (path === "/client/v1/chats/create" && this.sessionAPI) {
        if (request.method === "GET") {
          const result = await this.sessionAPI.chatCreationOptions();
          this.authenticateRequest(request);
          return reply(response, 200, result);
        }
        if (request.method === "POST") {
          const authenticate = this.creationAuthenticator(request);
          const input = await body(request, 29 * 1024 * 1024);
          const receipt = await this.sessionAPI.createChat(authenticate(), input, authenticate);
          return reply(response, 200, wantsCreationResult(request) ? chatCreationResult(receipt) : receipt);
        }
        throw deviceError("ROUTE_NOT_AVAILABLE", 404);
      }
      if (request.method==="POST" && path.startsWith("/client/v1/projects/git/") && this.sessionAPI?.entityCommands?.projectGit) {
        if (!this.resourceWritesAllowed && path !== "/client/v1/projects/git/options")
          throw deviceError("CAPABILITY_UNAVAILABLE",403);
        const input = await body(request,64*1024);
        const result = await this.sessionAPI.entityCommands.projectGit(path.slice("/client/v1/projects/git/".length),
          input,this.authenticateRequest(request),()=>this.authenticateRequest(request));
        this.authenticateRequest(request);
        return reply(response,200,result);
      }
      if (path === "/client/v1/projects/create" && this.sessionAPI) {
        if (request.method === "GET") {
          const result = await this.sessionAPI.projectCreationOptions(identity);
          this.authenticateRequest(request);
          return reply(response, 200, result);
        }
        if (request.method === "POST") {
          const input = await body(request, 64 * 1024);
          if (input.maintenance && !this.resourceWritesAllowed) throw deviceError("CAPABILITY_UNAVAILABLE", 403);
          const receipt = await this.sessionAPI.createProject(this.authenticateRequest(request),
            input, () => this.authenticateRequest(request));
          if (!wantsCreationResult(request)) return reply(response, 202, receipt);
          return reply(response, receipt.status === "completed" ? 201 : 202, projectCreationResult(null, receipt));
        }
        throw deviceError("ROUTE_NOT_AVAILABLE", 404);
      }
      if (projectWorkerSessions && this.sessionAPI && ["GET", "POST"].includes(request.method)) {
        const projectId = decode(projectWorkerSessions[1], "INVALID_PROJECT_ID");
        if (request.method === "GET") {
          const result = await this.sessionAPI.projectWorkerSessionOptions(identity, projectId, url.searchParams);
          this.authenticateRequest(request);
          return reply(response, 200, result);
        }
        if (!this.resourceWritesAllowed) throw deviceError("CAPABILITY_UNAVAILABLE", 403);
        const authenticate = this.creationAuthenticator(request);
        const input = await body(request, 29 * 1024 * 1024);
        return reply(response, 202, await this.sessionAPI.createProjectWorkerSession(authenticate(), projectId, input, authenticate));
      }
      if (discussion && this.sessionAPI && ["GET", "POST"].includes(request.method)) {
        let projectId;
        try { projectId = decodeURIComponent(discussion[1]); } catch { throw deviceError("INVALID_PROJECT_ID", 400); }
        if (request.method === "GET") {
          const result = await this.sessionAPI.discussionOptions(identity, projectId);
          this.authenticateRequest(request);
          return reply(response, 200, result);
        }
        const input = await body(request);
        return reply(response, 202, await this.sessionAPI.openDiscussion(this.authenticateRequest(request), projectId,
          input, () => this.authenticateRequest(request)));
      }
      if (deletionOperation && request.method === "GET" && this.sessionAPI) {
        const result = await this.sessionAPI.workerSessionDeletionNotification(identity, decode(deletionOperation[1], "INVALID_OPERATION_ID"));
        this.authenticateRequest(request);
        return reply(response, 200, result);
      }
      if ((workerSessionEntity || projectEntity) && this.sessionAPI) {
        let entityId;
        try { entityId = decodeURIComponent((workerSessionEntity ?? projectEntity)[1]); } catch { throw deviceError(workerSessionEntity ? "INVALID_TASK_ID" : "INVALID_PROJECT_ID", 400); }
        const route = (workerSessionEntity ?? projectEntity)[2];
        const isRead = route === "management" || route === "deletion" || route === "local-state";
        if (request.method === "GET" && isRead) {
          const result = route === "local-state" ? await this.sessionAPI.projectLocalState(identity, entityId)
            : route === "deletion" ? await this.sessionAPI.workerSessionDeletionPlan(identity, entityId)
            : workerSessionEntity ? await this.sessionAPI.workerSessionManagement(identity, entityId) : await this.sessionAPI.projectManagement({ ...identity, resourceWritesAllowed:this.resourceWritesAllowed }, entityId);
          this.authenticateRequest(request);
          return reply(response, 200, result);
        }
        if (request.method === "POST" && !isRead) {
          if (identity.sshWorkspace && !this.resourceWritesAllowed) throw deviceError("CAPABILITY_UNAVAILABLE", 403);
          const input = await body(request, 64 * 1024);
          const revalidate = () => ({...this.authenticateRequest(request), resourceWritesAllowed:this.resourceWritesAllowed});
          const current = revalidate();
          return reply(response, 202, await (workerSessionEntity
            ? this.sessionAPI.workerSessionCommand(current, entityId, route, input, revalidate)
            : this.sessionAPI.projectCommand(current, entityId, route, input, revalidate)));
        }
        throw deviceError("ROUTE_NOT_AVAILABLE", 404);
      }
      const automation = /^\/client\/v1\/control\/automations\/([^/]+)$/.exec(path);
      if (automation && this.controlAPI && this.sessionAPI?.inspector?.schedules) {
        const id = decode(automation[1], "INVALID_AUTOMATION_ID");
        const writable = this.detailWritesAllowed && this.resourceWritesAllowed;
        const authenticate = () => this.authenticateRequest(request);
        if (request.method === "GET") {
          const result = await clientAutomationDetail(this.sessionAPI, identity, id, writable, url.searchParams.get("beforeRun"));
          authenticate();
          return reply(response, 200, result);
        }
        if (request.method === "POST") {
          if (!writable) throw deviceError("CAPABILITY_UNAVAILABLE", 403);
          const input = await body(request, 4096);
          const result = await clientAutomationCommand(this.sessionAPI, authenticate(), id, input, authenticate);
          authenticate();
          return reply(response, 202, result);
        }
      }
      if (request.method === "GET" && (control || repository) && this.controlAPI) {
        let result;
        if (control) {
          result = await this.controlAPI.list(control[1], url.searchParams);
          if (identity.sshWorkspace && control[1] === "agents") result = workspaceRolePage(result);
        } else {
          let id;
          try { id = decodeURIComponent(repository[1]); } catch { throw deviceError("INVALID_REPOSITORY_ID", 400); }
          result = await this.controlAPI.repository(id);
        }
        this.authenticateRequest(request);
        return reply(response, 200, result);
      }
      if (request.method === "POST" && ((path === "/client/v1/worktrees/local" && this.worktreeAPI) ||
          (path === "/client/v1/desktop-ssh" && this.hostRelay?.ssh))) {
        const revalidate = () => {
          const fresh = this.authenticateRequest(request);
          if (!this.resourceWritesAllowed || !identity.desktopOwner || fresh.desktopOwner !== true || fresh.pairedDevice ||
              fresh.cloudWorkspace || fresh.sshWorkspace || request.headers["x-corptie-host-key"] !== undefined ||
              fresh.deviceId !== identity.deviceId || fresh.serverId !== identity.serverId) throw deviceError("LOCAL_USER_REQUIRED",403);
        };
        revalidate();
        const input = await body(request, 256 * 1024);
        revalidate();
        const result = path === "/client/v1/desktop-ssh" ?
          await desktopSsh(this.hostRelay,input,revalidate) : await this.worktreeAPI.desktop.perform(input, identity, revalidate);
        revalidate();
        return reply(response, 200, result);
      }
      if (this.worktreeAPI && (worktreeRepositories || worktreeDiff || worktreeLocalState || worktreeRepository || worktreePushStatus || worktreeDelete
          || worktreeWorkspaceAction || worktreeService || worktreeServiceAction || worktreePlan
          || worktreeBranches || worktreeCandidate || worktreeRepositoryJobs || worktreeJob || worktreeJobAction)) {
        worktreeDiagnosticAllowed = true;
        let result;
        if (worktreeRepositories && request.method === "GET") {
          result = await this.worktreeAPI.repositories();
        } else if (worktreeDiff && request.method === "GET") {
          result = await this.worktreeAPI.diff(decode(worktreeDiff[1], "INVALID_REPOSITORY_ID"),
            decode(worktreeDiff[2], "INVALID_WORKTREE_ID"), url.searchParams.get("path"));
        } else if (worktreeLocalState && ["GET", "POST"].includes(request.method)) {
          if (request.method === "POST" && !this.resourceWritesAllowed) throw deviceError("CAPABILITY_UNAVAILABLE", 403);
          const input = request.method === "POST" ? await body(request, 1024) : null;
          this.authenticateRequest(request);
          result = await this.worktreeAPI.localState(decode(worktreeLocalState[1], "INVALID_REPOSITORY_ID"),
            decode(worktreeLocalState[2], "INVALID_WORKTREE_ID"), input);
        } else if (request.method === "GET" && worktreeBranches) {
          result = await this.worktreeAPI.branches(decode(worktreeBranches[1], "INVALID_REPOSITORY_ID"),
            url.searchParams.get("comparisonTarget"), { readOnly: !this.resourceWritesAllowed });
        } else if (request.method === "GET" && worktreeRepository) {
          const forceFreshValues = url.searchParams.getAll("forceFresh");
          if ([...url.searchParams.keys()].some(key => key !== "forceFresh") || forceFreshValues.length > 1
              || forceFreshValues.some(value => !["true", "false"].includes(value))) {
            throw deviceError("INVALID_QUERY", 400);
          }
          result = await this.worktreeAPI.repository(
            decode(worktreeRepository[1], "INVALID_REPOSITORY_ID"),
            { forceFresh: url.searchParams.get("forceFresh") === "true" }
          );
        } else if (request.method === "GET" && worktreePushStatus) {
          result = await this.worktreeAPI.gitHubPushStatus(
            decode(worktreePushStatus[1], "INVALID_REPOSITORY_ID"),
            decode(worktreePushStatus[2], "INVALID_WORKTREE_ID")
          );
        } else if (request.method === "GET" && worktreeService) {
          result = await this.worktreeAPI.developmentService(decode(worktreeService[1], "INVALID_REPOSITORY_ID"));
        } else if (request.method === "GET" && worktreeJob) {
          result = await this.worktreeAPI.job(decode(worktreeJob[1], "INVALID_JOB_ID"));
        } else if (request.method === "POST") {
          if (identity.sshWorkspace && !this.resourceWritesAllowed) throw deviceError("CAPABILITY_UNAVAILABLE", 403);
          const input = await body(request, 64 * 1024);
          this.authenticateRequest(request);
          if (worktreeBranches) {
            if (input?.action === "delete_merged" && !this.resourceWritesAllowed) throw deviceError("CAPABILITY_UNAVAILABLE", 403);
            result = await this.worktreeAPI.branchAction(decode(worktreeBranches[1], "INVALID_REPOSITORY_ID"), input);
          }
          else if (worktreeDelete) result = await this.worktreeAPI.deleteWorktree(
            decode(worktreeDelete[1], "INVALID_REPOSITORY_ID"), decode(worktreeDelete[2], "INVALID_WORKTREE_ID"), input
          );
          else if (worktreeWorkspaceAction) result = await this.worktreeAPI.workspaceAction(
            decode(worktreeWorkspaceAction[1], "INVALID_REPOSITORY_ID"),
            decode(worktreeWorkspaceAction[2], "INVALID_WORKTREE_ID"),
            decode(worktreeWorkspaceAction[3], "INVALID_ACTION"), input
          );
          else if (worktreeServiceAction) result = await this.worktreeAPI.developmentServiceAction(
            decode(worktreeServiceAction[1], "INVALID_REPOSITORY_ID"),
            decode(worktreeServiceAction[2], "INVALID_ACTION"), input
          );
          else if (worktreePlan) result = await this.worktreeAPI.createPlan(
            decode(worktreePlan[1], "INVALID_REPOSITORY_ID"), input
          );
          else if (worktreeCandidate) result = await this.worktreeAPI.createCandidate(
            decode(worktreeCandidate[1], "INVALID_REPOSITORY_ID"), input
          );
          else if (worktreeRepositoryJobs) result = await this.worktreeAPI.startCandidate(
            decode(worktreeRepositoryJobs[1], "INVALID_REPOSITORY_ID"), input
          );
          else if (worktreeJobAction) result = await this.worktreeAPI.jobAction(
            decode(worktreeJobAction[1], "INVALID_JOB_ID"),
            decode(worktreeJobAction[2], "INVALID_ACTION"), input
          );
          else throw deviceError("ROUTE_NOT_AVAILABLE", 404);
        } else throw deviceError("ROUTE_NOT_AVAILABLE", 404);
        this.authenticateRequest(request);
        return reply(response, worktreeRepositoryJobs ? integrationJobAccepted : 200, result);
      }
      if (request.method === "GET" && search && this.sessionAPI?.search) {
        const result = await this.sessionAPI.search(identity, url.searchParams);
        this.authenticateRequest(request);
        return reply(response, 200, result);
      }
      if (request.method === "GET" && path === "/client/v1/events") {
        return this.events.attach(response, () => this.authenticateRequest(request), request.headers["x-corptie-relay-cloud-device-id"] ? "cloud" : "lan");
      }
      if (request.method === "GET" && eventV2) {
        const sessionId = url.searchParams.get("sessionId");
        if (sessionId != null && (!sessionId || sessionId.length > 512)) throw deviceError("INVALID_SESSION_ID", 400);
        const stateRevision = Number(url.searchParams.get("stateRevision") ?? 0);
        const timelineRevision = Number(url.searchParams.get("timelineRevision") ?? 0);
        if (![stateRevision, timelineRevision].every(value => Number.isSafeInteger(value) && value >= 0)) {
          throw deviceError("INVALID_QUERY", 400);
        }
        return this.events.attachV2(response, () => this.authenticateRequest(request), {
          route: request.headers["x-corptie-relay-cloud-device-id"] ? "cloud" : "lan",
          sessionId, stateRevision, timelineRevision, ...parseRealtimeResumeQuery(url.searchParams),
          workspaceOnly: request.headers["x-corptie-host-key"] !== undefined
        });
      }
      if (conversation && this.sessionAPI) {
        let sessionId;
        try { sessionId = decodeURIComponent(conversation[1]); } catch { throw deviceError("INVALID_SESSION_ID", 400); }
        if (conversation[2] === "fork") {
          if (!this.resourceWritesAllowed || !this.sessionAPI.fork) throw deviceError("CAPABILITY_UNAVAILABLE", 403);
          const { deviceId } = identity;
          if (typeof deviceId !== "string" || !deviceId) throw deviceError("DEVICE_AUTH_CHANGED", 403);
          const actor = { actorId: `user:paired-device:${deviceId}` };
          const revalidate = () => {
            if (!this.resourceWritesAllowed) throw deviceError("CAPABILITY_UNAVAILABLE", 403);
            if (this.authenticateRequest(request).deviceId !== deviceId) throw deviceError("DEVICE_AUTH_CHANGED", 403);
          };
          const resolved = await this.sessionAPI.session(sessionId);
          if (request.method === "GET") {
            if (url.searchParams.size !== 1 || !url.searchParams.get("itemId")) throw deviceError("INVALID_QUERY", 400);
            revalidate();
            const preview = await this.sessionAPI.fork.preview(resolved.sessionId, url.searchParams.get("itemId"), actor);
            revalidate();
            return reply(response, 200, preview);
          }
          if (request.method !== "POST") throw deviceError("REQUEST_NOT_ALLOWED", 405);
          const input = await body(request, 8192);
          if (input && (Object.hasOwn(input, "actor") || Object.hasOwn(input, "actorId") || Object.hasOwn(input, "deviceId")))
            throw deviceError("INVALID_FORK_INPUT", 400);
          revalidate();
          const result = await this.sessionAPI.fork.create(resolved.sessionId, input, actor, {
            revalidate, publish: action => this.authority.withStableDeviceGrants(action)
          });
          revalidate();
          return reply(response, 201, { sessionID: result.session.id });
        }
        if (conversation[2] === "session-startup" && ["GET", "POST"].includes(request.method)) {
          if (request.method === "GET" && (url.searchParams.getAll("workerSessionId").length !== 1
              || [...url.searchParams.keys()].some(key => key !== "workerSessionId"))) throw deviceError("INVALID_QUERY", 400);
          const input = request.method === "POST" ? await body(request, 2048) : Object.fromEntries(url.searchParams);
          if (!input || Object.keys(input).some(key => !["workerSessionId", "startupOperationId"].includes(key))
            || typeof input.workerSessionId !== "string" || !input.workerSessionId || input.workerSessionId.length > 512
            || request.method === "POST" && (typeof input.startupOperationId !== "string" || !input.startupOperationId || input.startupOperationId.length > 200)) {
            throw deviceError("INVALID_INPUT", 400);
          }
          this.authenticateRequest(request);
          await this.sessionAPI.session(sessionId);
          if (!this.sessionAPI.taskCreation?.startup) throw deviceError("CAPABILITY_UNSUPPORTED", 409);
          const result = await this.sessionAPI.taskCreation.startup(sessionId, input.workerSessionId,
            request.method === "POST" ? input.startupOperationId : null);
          this.authenticateRequest(request);
          return reply(response, 200, result);
        }
        if (conversation[2] === "worker-sessions" && request.method === "GET") {
          const result = await this.sessionAPI.workerSessionCreationOptions(identity, sessionId, url.searchParams);
          this.authenticateRequest(request);
          return reply(response, 200, result);
        }
        if (conversation[2] === "worker-sessions" && request.method === "POST") {
          const input = await body(request, 160 * 1024);
          return reply(response, 202, await this.sessionAPI.createWorkerSession(this.authenticateRequest(request),
            sessionId, input, () => this.authenticateRequest(request)));
        }
        if (conversation[2] === "conversation-commands" && request.method === "GET") {
          const result = await this.sessionAPI.commandCatalog(identity, sessionId);
          this.authenticateRequest(request);
          return reply(response, 200, result);
        }
        if (conversation[2] === "conversation-commands" && request.method === "POST") {
          const input = await body(request, 70 * 1024);
          const current = this.authenticateRequest(request);
          return reply(response, 202, await this.sessionAPI.conversationCommand(current, sessionId, input,
            () => this.authenticateRequest(request)));
        }
        if (conversation[2] === "approval" && request.method === "POST") {
          const input = await body(request, 4096);
          return reply(response, 202, await this.sessionAPI.approval(
            this.authenticateRequest(request), sessionId, input,
            () => this.authenticateRequest(request)));
        }
        if (conversation[2] === "user-input" && request.method === "POST") {
          const input = await body(request, 64 * 1024);
          return reply(response, 202, await this.sessionAPI.userInput(
            this.authenticateRequest(request), sessionId, input,
            () => this.authenticateRequest(request)));
        }
        if (conversation[2] === "collaboration-confirmation" && request.method === "POST") {
          const input = await body(request, 4096);
          return reply(response, 202, await this.sessionAPI.collaborationConfirmation(
            this.authenticateRequest(request), sessionId, input,
            () => this.authenticateRequest(request)));
        }
        if (conversation[2] === "composer" && ["GET", "POST"].includes(request.method)) {
          if (request.method === "POST" && !this.resourceWritesAllowed) {
            throw deviceError("CAPABILITY_UNAVAILABLE", 403);
          }
          const input = request.method === "POST" ? await body(request, 4096) : null;
          const result = await this.sessionAPI.configuration(this.authenticateRequest(request), sessionId, input,
            () => this.authenticateRequest(request), composerCatalog ? url.searchParams.get("providerId") : null);
          this.authenticateRequest(request);
          return reply(response, 200, result);
        }
//         if (request.method === "GET" && conversation[2] === "user-message-navigation") {
//           const result = await this.sessionAPI.userMessageNavigation(identity, sessionId, url.searchParams);
//           this.authenticateRequest(request);
//           return reply(response, 200, result);
//         }
        if (request.method === "GET" && conversation[2] === "quick-messages") {
          const result = await this.sessionAPI.quickMessages(identity, sessionId);
          this.authenticateRequest(request);
          return reply(response, 200, result);
        }
        if (conversation[2] === "workspace-history") {
          if (request.method !== "GET") throw deviceError("ROUTE_NOT_AVAILABLE",404);
          const result = await this.sessionAPI.workspaceHistory(identity,sessionId,url.searchParams,()=>this.authenticateRequest(request));
          return reply(response,200,result);
        }
        if (request.method === "GET" && conversation[2] === "messages") {
          const result = await this.sessionAPI.messages(identity, sessionId, url.searchParams);
          this.authenticateRequest(request);
          return reply(response, 200, result);
        }
        if (conversation[2] === "audio") {
          if (request.method !== "GET") throw deviceError("ROUTE_NOT_AVAILABLE", 404);
          const data = await this.sessionAPI.voice(identity, sessionId, url.searchParams);
          this.authenticateRequest(request);
          response.writeHead(200, { "content-type": "audio/wav", "content-length": data.length,
            "cache-control": "private, no-store", "x-content-type-options": "nosniff" });
          return response.end(data);
        }
        if (conversation[2] === "workspace-files") {
          if (request.method !== "POST" || !this.sessionAPI.readSession) throw deviceError("ROUTE_NOT_AVAILABLE", 404);
          const authorize = () => {
            const actor = this.authenticateRequest(request);
            if (!this.resourceWritesAllowed || actor.deviceId !== identity.deviceId ||
                !canReadWorkspaceFiles(actor, this.authority.state.devices)) throw deviceError("WORKSPACE_FILES_DENIED", 403);
          };
          authorize();
          const input = await body(request, 16 * 1024);
          const result = await workspaceFiles(input, async () =>
            (await this.sessionAPI.readSession(sessionId, { includeWorkspaceFiles: true }))?.workspaceFiles);
          authorize();
          return reply(response, 200, result);
        }
        if (conversation[2] === "resources") {
          if (request.method !== "GET") throw deviceError("ROUTE_NOT_AVAILABLE", 404);
          const resource = await this.sessionAPI.resource(identity, sessionId, url.searchParams);
          this.authenticateRequest(request);
          const preview = url.searchParams.get("variant") === "preview";
          const transfer = messageImageResponse(request, resource, preview ? "" : url.searchParams.get("path"));
          if (preview) transfer.headers["x-corptie-image-variant"] = "preview";
          response.writeHead(transfer.status, transfer.headers);
          return response.end(transfer.data);
        }
        if (request.method === "GET" && conversation[2] === "images") {
          const image = await this.sessionAPI.image(identity, sessionId, url.searchParams);
          this.authenticateRequest(request);
          response.writeHead(200, { "content-type": image.contentType, "content-length": image.byteLength,
            ...(url.searchParams.get("variant") === "preview" ? { "x-corptie-image-variant": "preview" } : {}),
            "cache-control": url.searchParams.has("referenceId") || url.searchParams.get("path")?.includes("/references/") ? "private, no-store" : "private, max-age=31536000, immutable", "x-content-type-options": "nosniff" });
          return response.end(image.data);
        }
        if (conversation[2] === "images") throw deviceError("ROUTE_NOT_AVAILABLE", 404);
        if (request.method === "POST" && conversation[2] === "read-receipt") {
          const input = await body(request, 1024);
          return reply(response, 200, await this.sessionAPI.readReceipt(this.authenticateRequest(request), sessionId, input));
        }
        if (request.method === "GET" && conversation[2] === "capabilities") {
          const result = await this.sessionAPI.capabilities(identity, sessionId, {
            ownerWrites: this.resourceWritesAllowed === true,
            workspace: request.headers.accept === "application/json; profile=corptie-workspace-session"
          });
          this.authenticateRequest(request);
          return reply(response, 200, result);
        }
        if (request.method === "GET" && conversation[2] === "usage") {
          const freshAccountValues = url.searchParams.getAll("freshAccount");
          if ([...url.searchParams.keys()].some(key => key !== "freshAccount")
              || freshAccountValues.length > 1
              || freshAccountValues.some(value => value !== "1")) {
            throw deviceError("REQUEST_NOT_ALLOWED", 403);
          }
          const result = await this.sessionAPI.usage(identity, sessionId,
            { freshAccount: freshAccountValues[0] === "1" });
          this.authenticateRequest(request);
          return reply(response, 200, result);
        }
        if (conversation[2] === "usage") throw deviceError("ROUTE_NOT_AVAILABLE", 404);
        if (request.method === "POST" && ["messages", "stop"].includes(conversation[2])) {
          const input = await body(request, conversation[2] === "messages" ? 29 * 1024 * 1024 : 4096);
          // Recheck after reading the body: the device may have been revoked meanwhile.
          const current = this.authenticateRequest(request);
          return reply(response, 202, await this.sessionAPI.command(current, sessionId,
            conversation[2] === "messages" ? "send" : "stop", input));
        }
        if (request.method === "POST" && conversation[2] === "message-deliveries") {
          const input = await body(request, 29 * 1024 * 1024);
          return reply(response, 202, await this.sessionAPI.reliableMessage(this.authenticateRequest(request),
            sessionId, input, () => this.authenticateRequest(request)));
        }
      }
      if (commandReceipt && request.method === "GET" && this.sessionAPI) {
        const id = commandReceipt[1];
        const requestId = syncReceipt ? sessionSyncRequestId(id) : id;
        const receipt = await this.sessionAPI.receipt(identity, requestId, syncReceipt);
        return reply(response, 200, { ...receipt, requestId: id });
      }
      if (request.method === "GET" && inventory && this.readAPI) {
        return reply(response, 200, await this.readAPI.list(inventory[1] === "worker-sessions" ? "workerSessions" : inventory[1], url.searchParams));
      }
      if (request.method === "GET" && projectAvatar && this.readAPI?.projectAvatar) {
        let projectId;
        try { projectId = decodeURIComponent(projectAvatar[1]); } catch { throw deviceError("INVALID_PROJECT_ID", 400); }
        const avatar = await this.readAPI.projectAvatar(projectId);
        this.authenticateRequest(request);
        if (request.headers["if-none-match"] === avatar.etag) { response.writeHead(304, { etag: avatar.etag }); return response.end(); }
        return streamFile(response, avatar);
      }
      if (request.method === "GET" && path === "/client/v1/me") {
        if (request.headers["x-corptie-route-info"] !== "1" || identity.sshWorkspace) {
          return reply(response, 200, identity);
        }
        return reply(response, 200, { ...identity, cloudHostID: this.cloudHostID ?? null,
          hostCertificate: this.certificate ?? null });
      }
      // Pairing readiness is deliberately distinct from business API readiness.
      if (request.method === "GET" && path === "/client/v1/capabilities") {
        const management = !identity.cloudWorkspace && (!identity.sshWorkspace || identity.workspaceOwner);
        return reply(response, 200, { schemaVersion: 1, service: "corptie", deviceAuthentication: true,
          deviceIcon: await localDeviceIcon,
          businessAPI: Boolean(this.readAPI), readOnly: !this.sessionAPI && !this.worktreeAPI,
          inspectorWrite: Boolean(management && this.resourceWritesAllowed && this.sessionAPI?.inspector),
          desktopSsh: Boolean(identity.desktopOwner && this.hostRelay?.ssh && this.resourceWritesAllowed),
          localDelivery: Boolean(identity.desktopOwner && this.worktreeAPI?.desktop && this.resourceWritesAllowed),
          localCollaboration: Boolean(identity.desktopOwner && this.sessionAPI?.inspector),
          localWorkspaceRecovery: Boolean(identity.desktopOwner && this.sessionAPI?.inspector &&
            this.resourceWritesAllowed && this.desktopWorkspaceRecovery),
          projectDiscussion: Boolean(this.sessionAPI?.projectDiscussion),
          workerSessionManagement: Boolean(this.sessionAPI?.entityCommands),
          projectManagement: Boolean(this.sessionAPI?.entityCommands),
          projectCreation: Boolean(this.sessionAPI?.entityCommands?.createProject),
          chatCreation: Boolean(this.sessionAPI?.chatCreation),
          search: this.sessionAPI?.search ? { schemaVersion: 1 } : null,
          inventoryLists: Boolean(this.readAPI), messages: Boolean(this.sessionAPI),
          projectDeletion: Boolean(management && this.resourceWritesAllowed && this.sessionAPI?.entityCommands?.deleteProject),
          sessionCleanup: Boolean(management && this.resourceWritesAllowed && this.sessionAPI?.entityCommands?.sessionCleanup),
          controlRead: Boolean(management && this.controlAPI), controlWrite: Boolean(!identity.sshWorkspace && !identity.cloudWorkspace && this.worktreeAPI),
          automationDetails: Boolean(management && this.controlAPI && this.sessionAPI?.inspector?.schedules),
          automationOptions: Boolean(management && this.controlAPI && this.sessionAPI?.schedule && this.resourceWritesAllowed),
          automationCreation: Boolean(management && this.controlAPI && this.sessionAPI?.schedule && this.resourceWritesAllowed),
          resourceNameSort: Boolean(management && this.resourceAPI),
          resourceLibrary: Boolean(management && this.resourceAPI),
          worktreeSync: Boolean(!identity.sshWorkspace && !identity.cloudWorkspace && this.worktreeAPI && this.resourceWritesAllowed),
          eventStream: true, eventRecovery: "snapshot-on-connect",
          realtime: { protocol: "sse-v2", pushPayloads: true, serverSnapshots: true, operationNotifications: { schemaVersion: 1 } }, remoteFileAccess: false });
      }
      throw deviceError("ROUTE_NOT_AVAILABLE", 404);
    } catch (error) {
      logError("device-gateway.request", error, { stage: "request" });
      const status = error.status ?? error.statusCode ?? 500;
      if (worktreeDiagnosticAllowed) {
        try {
          this.authenticateRequest(request);
        } catch (authError) {
          return reply(response, authError.status ?? authError.statusCode ?? 401, { code: authError.code ?? "INVALID_CREDENTIAL" });
        }
        const details = worktreeErrorBody(error);
        const code = details.code ?? "DEVICE_SERVICE_ERROR";
        // Internal errors may contain a redacted Git message, never resource details.
        if (status >= 500 || status === 401 || status === 403) {
          return reply(response, status, { code, error: details.error, retryable: details.retryable });
        }
        if (code !== "PLAN_REFRESH_REQUIRED") {
          delete details.candidate;
          delete details.diff;
        }
        return reply(response, status, { ...details, code });
      }
      reply(response, status, {
        code: error.code ?? "DEVICE_SERVICE_ERROR",
        ...(error.code === "UPDATE_REQUIRED" && {target:error.target, feature:error.feature}),
        ...(status < 500 ? { error: error.message } : {}),
        ...(status < 500 && error.busyContext ? {busyContext:worktreeErrorBody(error).busyContext} : {}),
        ...(typeof error.retryable === "boolean" ? { retryable: error.retryable } : {}),
        ...(status < 500 && error.commitPolicyBlocker ? {commitPolicyBlocker:error.commitPolicyBlocker,commitReviewId:error.commitReviewId} : {}),
        ...(error.code === "PLAN_REFRESH_REQUIRED" ? {
          candidate: error.candidate,
          diff: error.diff
        } : {})
      });
    }
  }

  async start({ key, cert, host = "127.0.0.1", port = 0 }) {
    this.server = https.createServer({ key, cert, minVersion: "TLSv1.2", maxHeaderSize: 8192,
      requestTimeout: 10_000, headersTimeout: 5000, keepAliveTimeout: 5000 },
    (request, response) => void this.handle(request, response));
    this.server.on("upgrade", (request, socket, head) => this.upgrade(request, socket, head));
    this.server.on("secureConnection", socket => {
      this.sockets.set(socket, null);
      socket.once("close", () => this.sockets.delete(socket));
    });
    this.authority.listeners.add(this.onRevoke);
    await new Promise((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(port, host, resolve);
    });
    return this.server.address();
  }

  async close({ keepHostRelay = false } = {}) {
    if (!keepHostRelay) await this.hostRelay.close();
    this.events.close();
    if (this.sessionAPI?.inspector?.store) detailServiceFor(this.sessionAPI.inspector.store)
      .clearCache({ serverId: this.authority.state.serverId });
    this.authority.listeners.delete(this.onRevoke);
    for (const socket of this.sockets.keys()) socket.destroy();
    if (!this.server?.listening) return;
    this.server.closeAllConnections();
    await new Promise(resolve => this.server.close(resolve));
  }

  async handleSessionDetail(request, response, url, identity) {
    const path = url.pathname;
    const detailAction = /^\/client\/v1\/sessions\/([^/]+)\/detail\/(read|actions|receipts\/[A-Za-z0-9_-]{8,128})$/.exec(path);
    if (detailAction && this.detailActions) {
      const id = decode(detailAction[1], "INVALID_SESSION_ID"), scope = this.sessionAPI.inspector.scope(id, identity);
      const authenticate = detailV2PinnedAuthenticate(() => this.authenticateRequest(request), current => {
        const next = this.sessionAPI.inspector.scope(id, current); return next.logicalSessionId ?? next.sessionId;
      }, identity, scope.logicalSessionId ?? scope.sessionId);
      handleDetailActionHttp({ request, response, url, service: this.detailActions, authenticate, sendJson: reply,
        route: "pairedDevice", writesAllowed: this.detailWritesAllowed });
      return;
    }
    const detailSync = /^\/client\/v1\/sessions\/([^/]+)\/detail\/sync$/.exec(path);
    if (detailSync && this.sessionAPI?.inspector) {
      if (request.method !== "POST") throw deviceError("DETAIL_REQUEST_NOT_ALLOWED", 405);
      if (request.headers.accept !== "text/event-stream; corptie-detail=native-v2") throw deviceError("DETAIL_CATALOG_UNSUPPORTED", 409);
      const id = decode(detailSync[1], "INVALID_SESSION_ID");
      const scope = this.sessionAPI.inspector.scope(id, identity);
      const input = await readDetailV2Request(request);
      await refreshDetailScope();
      const service = detailServiceFor(this.sessionAPI.inspector.store);
      const canonical = scope.logicalSessionId ?? scope.sessionId;
      const authenticate = detailV2PinnedAuthenticate(() => this.authenticateRequest(request), current => {
        const next = this.sessionAPI.inspector.scope(id, current); return next.logicalSessionId ?? next.sessionId;
      }, identity, canonical);
      return service.attachV2(response, authenticate, canonical, request, input);
    }
    const detail = /^\/client\/v1\/sessions\/([^/]+)\/detail(?:\/(events|capabilities))?$/.exec(path);
    if (detail && this.sessionAPI?.inspector) {
      if (request.method !== "GET") throw deviceError("DETAIL_REQUEST_NOT_ALLOWED", 405);
      if (detail[2] === "capabilities") {
        const id = decode(detail[1], "INVALID_SESSION_ID");
        this.sessionAPI.inspector.scope(id, identity);
        const update = detailCapabilitiesUpdate(request.headers.accept);
        if (update) return reply(response, 409, update);
        return reply(response, 200, detailServiceFor(this.sessionAPI.inspector.store).deliveryCapabilities());
      }
      const negotiation = !detail[2] ? detailV2GetNegotiation(request) : null;
      const v2 = negotiation !== null;
      if (!v2 && !acceptsNativeDetail(request)) throw deviceError("DETAIL_CATALOG_UNSUPPORTED", 409);
      const id = decode(detail[1], "INVALID_SESSION_ID");
      const scope = this.sessionAPI.inspector.scope(id, identity);
      const authenticate = detailV2PinnedAuthenticate(() => this.authenticateRequest(request), current => {
        const next = this.sessionAPI.inspector.scope(id, current); return next.logicalSessionId ?? next.sessionId;
      }, identity, scope.logicalSessionId ?? scope.sessionId);
      const service = detailServiceFor(this.sessionAPI.inspector.store);
      if (v2 && !service.acceptsDeliveryCatalog(negotiation.catalog)) throw deviceError("DETAIL_CATALOG_UNSUPPORTED", 409);
      if (requestsNativeBusiness(request)) {
        const canonical = scope.logicalSessionId ?? scope.sessionId;
        if (detail[2]) return service.attachNativeBusiness(response, authenticate, canonical, request);
        return await sendNativeBusinessSnapshot(service, request, response, canonical, authenticate);
      }
      if (detail[2]) return service.events.attach(response, () => {
        const identity = authenticate(); this.sessionAPI.inspector.scope(id, identity); return identity;
      }, scope.logicalSessionId ?? scope.sessionId, request);
      if (v2) return await sendNegotiatedDetailSnapshot(service, request, response,
        scope.logicalSessionId ?? scope.sessionId, authenticate, negotiation);
      const result = service.snapshot(scope.logicalSessionId ?? scope.sessionId, { identity });
      authenticate(); return reply(response, 200, result);
    }
    throw deviceError("ROUTE_NOT_AVAILABLE", 404);
  }

  async maintainBackend({ action, operationId, buildId, serverId, expectedPid, workloadPolicy }) {
    if (!this.maintenance || !this.inspectUpgradeBlockers || !currentBuild.buildId ||
        !this.resourceWritesAllowed || process.platform !== "linux") throw deviceError("MAINTENANCE_UNAVAILABLE", 409);
    const identity = this.authority.state.serverId;
    if (buildId !== currentBuild.buildId || (serverId && identity !== serverId)) throw deviceError("RELEASE_CHANGED", 409);
    if (action === "inspect" || action === "identity") {
      const blockers = action === "inspect" ? await this.inspectUpgradeBlockers(true) : [];
      return { pid: process.pid, serverId: identity, blockers,
        canInterruptApprovals: typeof this.interruptUpgradeApprovals === "function" };
    }
    if (serverId !== identity || typeof operationId !== "string" || !/^[0-9a-f-]{36}$/u.test(operationId)) {
      throw deviceError("INVALID_UPGRADE", 400);
    }
    if (action === "interruptApprovals") {
      if (expectedPid !== process.pid) throw deviceError("RELEASE_CHANGED", 409);
      return { interrupted: await this.interruptUpgradeApprovals() };
    }
    if (action === "prepare") {
      if (expectedPid !== process.pid) throw deviceError("RELEASE_CHANGED", 409);
      if (!validWorkloadPolicy(workloadPolicy)) throw deviceError("INVALID_UPGRADE", 400);
      return this.maintenance.prepare(operationId, this.inspectUpgradeBlockers, { workloadPolicy });
    }
    if (action === "release") {
      this.maintenance.release(operationId);
      return { state: "released" };
    }
    throw deviceError("INVALID_UPGRADE", 400);
  }

  async handleAdmin(request, response) {
    try {
      const address = request.socket.remoteAddress;
      if (!["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(address)
          || request.headers.origin || !this.authority.checkAdmin(bearer(request))) {
        throw deviceError("ADMIN_AUTH_REQUIRED", 403);
      }
      if (request.method === "POST" && request.url.startsWith("/internal/client-devices/backend-")) {
        if (!this.resourceWritesAllowed || !isDesktopRequest(request) || !isLocalAdmin(request, this.authority, bearer(request))
            || request.headers["x-corptie-relay-cloud-device-id"] !== undefined
            || request.headers["x-corptie-host-key"] !== undefined) throw deviceError("ADMIN_AUTH_REQUIRED", 403);
        const input = await body(request);
        if (!this.hostRelay.ssh) throw deviceError("SSH_CONNECTION_UNAVAILABLE", 503);
        return await handleBackendUpgrade(request.url, input, response, this.hostRelay, this.authority.state.serverId, reply);
      }
      if (request.method === "POST" && ["/internal/client-devices/remote-access", "/internal/client-devices/workspace-files",
          "/internal/client-devices/connected-host", "/internal/client-devices/open-desktop-host"].includes(request.url)) {
        if (!this.resourceWritesAllowed || !isDesktopRequest(request) || !isLocalAdmin(request, this.authority, bearer(request))
            || request.headers["x-corptie-host-key"] !== undefined) throw deviceError("ADMIN_AUTH_REQUIRED", 403);
        const input = await body(request);
        if (request.url.endsWith("/open-desktop-host")) {
          if (typeof input.connectionId !== "string" || Object.keys(input).length !== 1)
            throw deviceError("INVALID_SSH_CONNECTION", 400);
          return reply(response, 200, await this.hostRelay.open({ connectionId: input.connectionId, deviceId: this.authority.state.serverId }));
        }
        if (request.url.endsWith("/connected-host")) return this.hostRelay.connectedHost(input, response);
        if (request.url.endsWith("/workspace-files")) {
          if (request.headers["x-corptie-relay-cloud-device-id"] !== undefined) throw deviceError("ADMIN_AUTH_REQUIRED", 403);
          await this.authority.setWorkspaceFiles(input);
        } else await this.authority.setRemoteAccess(input);
        return reply(response, 200, this.status?.() ?? this.deviceInventory());
      }
      if (request.method === "POST" && request.url === "/internal/client-devices/revoke-incoming-host") {
        return reply(response, 200, await this.hostRelay.revokeIncoming(await body(request)));
      }
      if (request.method === "GET" && request.url === "/internal/client-devices") return reply(response, 200, this.deviceInventory());
      if (request.method === "POST" && request.url === "/internal/client-devices/invite") return reply(response, 201, this.authority.invite());
      if (request.method === "POST" && request.url === "/internal/client-devices/approve") {
        const input = await body(request);
        if (typeof input.approved !== "boolean") throw deviceError("APPROVAL_REQUIRED", 400);
        return reply(response, 200, this.authority.approve(input.pairingId, input.approved));
      }
      if (request.method === "POST" && request.url === "/internal/client-devices/revoke") {
        await this.authority.revoke((await body(request)).deviceId);
        return reply(response, 200, { revoked: true });
      }
      if (request.method === "POST" && request.url === "/internal/client-devices/delete") {
        await this.authority.deleteRevoked((await body(request)).deviceId);
        return reply(response, 200, { deleted: true });
      }
      throw deviceError("ROUTE_NOT_AVAILABLE", 404);
    } catch (error) { logError("device-gateway.admin", error, { stage: "admin" }); reply(response, error.status ?? 500, { code: error.code ?? "DEVICE_SERVICE_ERROR" }); }
  }
}

export async function startConfiguredDeviceGateway({ directory, preview, getSshWorkspaceServices = null, readAPI = null, controlAPI = null, verificationBudgetService = null,
  worktreeAPI = null, sessionAPIFactory = null, environment = process.env, detailActionService = null, detailWritesAllowed = false, automationNotifications = null }) {
  if (preview || environment.CORPTIE_REMOTE_ACCESS !== "1") return null;
  const host = environment.CORPTIE_REMOTE_HOST;
  const port = Number(environment.CORPTIE_REMOTE_PORT);
  if (!host || !Number.isInteger(port) || port < 1024 || port > 65535
      || !environment.CORPTIE_REMOTE_TLS_KEY || !environment.CORPTIE_REMOTE_TLS_CERT) {
    throw deviceError("REMOTE_TLS_CONFIGURATION_REQUIRED", 500);
  }
  const [key, cert] = await Promise.all([
    readFile(environment.CORPTIE_REMOTE_TLS_KEY), readFile(environment.CORPTIE_REMOTE_TLS_CERT)
  ]);
  const authority = new ClientDeviceAuthority(directory);
  await authority.initialize();
  const gateway = new ClientDeviceGateway(authority, {
    getSshWorkspaceServices, verificationBudgetService,
    detailActionService, detailWritesAllowed, automationNotifications,
    readAPI, controlAPI, worktreeAPI, sessionAPI: sessionAPIFactory?.() ?? null
  });
  try { await gateway.start({ host, port, key, cert }); }
  catch (error) { await gateway.close(); throw error; }
  return gateway;
}
import { requireSessionOwner, presentSessionManagement, clientSessionOwnershipCommand } from './clientSessionOwnershipCommands.mjs';
