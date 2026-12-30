import { randomUUID } from "node:crypto";
import { logCloudError } from "./errorDiagnostics.js";
import type { IncomingMessage, Server as HttpServer } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocket, WebSocketServer, type RawData } from "ws";
import type { PrincipalResolver } from "./auth.js";
import type { CloudConfig } from "./config.js";
import type { CloudDevice, CloudDeviceService } from "./devices.js";

export const RELAY_PROTOCOL_VERSION = 2;
const ROUTING_HEADER_BYTES = 17;
const CLOSED_CONNECTION_TTL_MS = 60_000;
const MAX_CLOSED_CONNECTIONS_PER_PEER = 256;

interface RelayPeer {
  role: "host" | "client";
  socket: WebSocket;
  accountId: string;
  device: CloudDevice;
  alive: boolean;
  grant: { id: string; until: number } | undefined;
  connectionIds: Set<string>;
  closedConnectionIds: Map<string, number>;
}

interface RelayConnection {
  id: string;
  accountId: string;
  client: RelayPeer;
  host: RelayPeer;
}

interface RelayHubOptions {
  server: HttpServer;
  config: CloudConfig;
  devices: CloudDeviceService;
  resolvePrincipal: PrincipalResolver;
}

export class RelayHub {
  private readonly webSockets: WebSocketServer;
  private readonly peers = new Set<RelayPeer>();
  private readonly connections = new Map<string, RelayConnection>();
  private readonly heartbeat: NodeJS.Timeout;

  constructor(private readonly options: RelayHubOptions) {
    this.webSockets = new WebSocketServer({
      noServer: true,
      maxPayload: options.config.relayMaxFrameBytes,
      perMessageDeflate: false,
      clientTracking: false
    });
    options.server.on("upgrade", (request, socket, head) => {
      void this.handleUpgrade(request, socket, head);
    });
    this.heartbeat = setInterval(() => this.heartbeatPeers(), options.config.relayHeartbeatMs);
    this.heartbeat.unref();
  }

  onlineHosts(accountId: string): Set<string> {
    const ids = new Set<string>();
    for (const peer of this.peers) {
      if (peer.role === "host" && peer.accountId === accountId && peer.socket.readyState === WebSocket.OPEN) {
        ids.add(peer.device.id);
      }
    }
    return ids;
  }

  withPresence(device: CloudDevice, online?: Set<string>) {
    if (!device.relay.host) return device;
    const hostOnline = !device.revokedAt && (online ?? this.onlineHosts(device.accountId)).has(device.id);
    return { ...device, hostOnline };
  }

  revokeDevice(accountId: string, deviceId: string): void {
    for (const peer of this.peers) {
      if (peer.accountId === accountId && peer.device.id !== deviceId) {
        this.sendControl(peer, { type: "device_revoked", deviceId });
      }
    }
    for (const peer of this.peers) {
      if (peer.accountId === accountId && peer.device.id === deviceId) {
        peer.socket.close(4003, "device revoked");
      }
    }
  }

  // The same device will reconnect with its new authorization. Peers must
  // drop the old channels, but must not retire the device as revoked.
  disconnectDevice(accountId: string, deviceId: string): void {
    for (const peer of this.peers) {
      if (peer.accountId === accountId && peer.device.id === deviceId) {
        this.removePeer(peer);
        peer.socket.terminate();
      }
    }
  }

  revokeAccount(accountId: string): void {
    for (const peer of this.peers) {
      if (peer.accountId === accountId) {
        this.sendControl(peer, { type: "account_revoked" });
        peer.socket.close(4003, "account authorization revoked");
      }
    }
  }

  async close(): Promise<void> {
    clearInterval(this.heartbeat);
    for (const peer of this.peers) peer.socket.terminate();
    this.connections.clear();
    this.peers.clear();
    await new Promise<void>((resolve) => this.webSockets.close(() => resolve()));
  }

  get connectionCount(): number {
    return this.connections.size;
  }

  private async handleUpgrade(request: IncomingMessage, socket: Duplex, head: Buffer): Promise<void> {
    try {
      const host = request.headers.host ?? `${this.options.config.host}:${this.options.config.port}`;
      const url = new URL(request.url ?? "/", `http://${host}`);
      if (url.pathname !== "/v1/relay") {
        rejectUpgrade(socket, 404, "Not Found");
        return;
      }
      const deviceId = url.searchParams.get("deviceId");
      if (!deviceId) {
        rejectUpgrade(socket, 400, "deviceId is required");
        return;
      }
      const role = url.searchParams.get("role");
      if (role !== "host" && role !== "client") {
        rejectUpgrade(socket, 400, "A relay role is required");
        return;
      }
      if (request.headers.cookie && (request.headers.authorization ||
          request.headers.origin !== this.options.config.publicBaseUrl)) {
        rejectUpgrade(socket, 403, "Invalid relay origin");
        return;
      }
      const webRequest = new Request(url, { method: "GET", headers: request.headers as HeadersInit });
      const principal = await this.options.resolvePrincipal(webRequest, ["connections:write"]);
      const device = this.options.devices.getAuthorizedForAccount(
        principal.accountId,
        deviceId,
        principal.authorizationSessionId
      );
      if (!device || device.revokedAt ||
          (role === "host" ? !device.relay.host : !device.relay.client?.length)) {
        rejectUpgrade(socket, 403, "Device is not active for this account");
        return;
      }
      this.webSockets.handleUpgrade(request, socket, head, (webSocket) => {
        this.acceptPeer(webSocket, principal.accountId, device, role, principal.nativeExpiry === undefined
          ? undefined : { id: principal.authorizationSessionId, until: principal.nativeExpiry });
      });
    } catch (error) {
      logCloudError("cloud.relay-upgrade", error);
      rejectUpgrade(socket, 401, "Authentication required");
    }
  }

  private acceptPeer(socket: WebSocket, accountId: string, device: CloudDevice, role: RelayPeer["role"], grant: RelayPeer["grant"]): void {
    const peer: RelayPeer = { socket, role, grant, accountId, device, alive: true,
      connectionIds: new Set(), closedConnectionIds: new Map() };
    this.peers.add(peer);
    socket.on("pong", () => { peer.alive = true; });
    socket.on("message", (data, isBinary) => {
      try {
        if (isBinary) this.forwardEncryptedFrame(peer, data);
        else this.handleControlMessage(peer, data.toString());
      } catch (error) {
        logCloudError("cloud.relay-message", error);
        const message = error instanceof Error ? error.message : "invalid relay message";
        socket.close(4002, message.slice(0, 120));
      }
    });
    socket.on("close", () => this.removePeer(peer));
    socket.on("error", (error) => { logCloudError("cloud.relay-socket", error); this.removePeer(peer); });
    this.sendControl(peer, { type: "ready", deviceId: device.id, protocolVersion: RELAY_PROTOCOL_VERSION });
  }

  private handleControlMessage(peer: RelayPeer, serialized: string): void {
    if (Buffer.byteLength(serialized) > 4_096) throw new Error("control message too large");
    const message = JSON.parse(serialized) as { connectionId?: string; type?: unknown; targetDeviceId?: unknown; requestId?: unknown };
    if (message.type === "disconnect" && typeof message.connectionId === "string") {
      if (peer.connectionIds.has(message.connectionId)) this.closeConnection(message.connectionId, "peer disconnected");
      return;
    }
    if (message.type !== "connect" || typeof message.targetDeviceId !== "string") {
      throw new Error("unsupported control message");
    }
    if (peer.role !== "client") throw new Error("host cannot initiate connections");
    const target = this.options.devices.getForAccount(peer.accountId, message.targetDeviceId);
    const requestId = typeof message.requestId === "string" ? message.requestId : null;
    if (!target || target.revokedAt || target.id === peer.device.id ||
        !target.relay.host || !peer.device.relay.client?.includes(target.relay.host)) {
      this.sendControl(peer, { type: "rejected", requestId, reason: "HOST_UNAVAILABLE" });
      return;
    }
    // An installation may maintain separate host and client sockets.
    const host = [...this.peers].find((candidate) =>
      candidate.role === "host" && candidate.accountId === peer.accountId &&
      candidate.device.id === target.id && candidate.socket.readyState === WebSocket.OPEN
    );
    if (!host) {
      this.sendControl(peer, { type: "rejected", requestId, reason: "HOST_OFFLINE" });
      return;
    }
    const connectionId = randomUUID();
    const connection: RelayConnection = { id: connectionId, accountId: peer.accountId, client: peer, host };
    this.connections.set(connectionId, connection);
    peer.connectionIds.add(connectionId);
    host.connectionIds.add(connectionId);
    this.sendControl(peer, {
      type: "connected",
      requestId,
      connectionId,
      peer: publicPeer(host.device)
    });
    this.sendControl(host, {
      type: "incoming",
      connectionId,
      peer: publicPeer(peer.device)
    });
  }

  private forwardEncryptedFrame(sender: RelayPeer, rawData: RawData): void {
    const frame = toBuffer(rawData);
    if (frame.length < ROUTING_HEADER_BYTES || frame[0] !== RELAY_PROTOCOL_VERSION) {
      throw new Error("invalid encrypted frame header");
    }
    const connectionId = bytesToUuid(frame.subarray(1, ROUTING_HEADER_BYTES));
    const connection = this.connections.get(connectionId);
    // A close control message can race frames already queued by either endpoint.
    // Only this exact peer's recently closed connections qualify; unknown IDs,
    // other accounts and nonparticipants must still fail authorization.
    if (!connection) {
      const expiresAt = sender.closedConnectionIds.get(connectionId);
      if (expiresAt !== undefined && expiresAt > Date.now()) return;
      sender.closedConnectionIds.delete(connectionId);
    }
    if (!connection || connection.accountId !== sender.accountId) throw new Error("unknown relay connection");
    const recipient = sender === connection.client ? connection.host : sender === connection.host ? connection.client : null;
    if (!recipient) throw new Error("sender is not part of relay connection");
    if (recipient.socket.readyState !== WebSocket.OPEN) {
      this.closeConnection(connectionId, "relay peer is offline");
      return;
    }
    if (recipient.socket.bufferedAmount + frame.length > this.options.config.relayMaxQueuedBytes) {
      this.closeConnection(connectionId, "relay backpressure limit reached");
      return;
    }
    recipient.socket.send(frame, { binary: true, compress: false });
  }

  private removePeer(peer: RelayPeer): void {
    if (!this.peers.delete(peer)) return;
    for (const connectionId of [...peer.connectionIds]) this.closeConnection(connectionId, "peer disconnected");
  }

  private closeConnection(connectionId: string, reason: string): void {
    const connection = this.connections.get(connectionId);
    if (!connection) return;
    this.connections.delete(connectionId);
    connection.client.connectionIds.delete(connectionId);
    connection.host.connectionIds.delete(connectionId);
    const now = Date.now();
    for (const peer of [connection.client, connection.host]) {
      for (const [id, expiresAt] of peer.closedConnectionIds) {
        if (expiresAt <= now) peer.closedConnectionIds.delete(id);
      }
      peer.closedConnectionIds.set(connectionId, now + CLOSED_CONNECTION_TTL_MS);
      while (peer.closedConnectionIds.size > MAX_CLOSED_CONNECTIONS_PER_PEER) {
        peer.closedConnectionIds.delete(peer.closedConnectionIds.keys().next().value!);
      }
    }
    this.sendControl(connection.client, { type: "disconnected", connectionId, reason });
    this.sendControl(connection.host, { type: "disconnected", connectionId, reason });
  }

  private sendControl(peer: RelayPeer, value: unknown): void {
    if (peer.socket.readyState === WebSocket.OPEN) peer.socket.send(JSON.stringify(value), { compress: false });
  }

  private heartbeatPeers(): void {
    for (const peer of this.peers) {
      if (peer.grant && peer.grant.until <= Date.now()) {
        peer.grant.until = this.options.devices.activeGrantExpiry(peer.grant.id);
        if (peer.grant.until <= Date.now()) {
          this.removePeer(peer);
          peer.socket.close(4003, "login expired");
          continue;
        }
      }
      if (!peer.alive) {
        peer.socket.terminate();
        continue;
      }
      peer.alive = false;
      peer.socket.ping();
    }
  }
}

function publicPeer(device: CloudDevice) {
  return {
    id: device.id,
    kind: device.kind,
    ...(device.deviceIcon && { deviceIcon: device.deviceIcon }),
    displayName: device.displayName,
    publicKeyAlgorithm: device.publicKeyAlgorithm,
    publicKey: device.publicKey,
    authEpoch: device.authEpoch
  };
}

function rejectUpgrade(socket: Duplex, status: number, message: string): void {
  if (socket.destroyed) return;
  socket.end(`HTTP/1.1 ${status} ${message}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
}

function toBuffer(data: RawData): Buffer {
  if (Buffer.isBuffer(data)) return data;
  if (data instanceof ArrayBuffer) return Buffer.from(data);
  return Buffer.concat(data);
}

export function uuidToBytes(value: string): Buffer {
  const hex = value.replaceAll("-", "");
  if (!/^[0-9a-f]{32}$/i.test(hex)) throw new Error("invalid connection UUID");
  return Buffer.from(hex, "hex");
}

function bytesToUuid(value: Buffer): string {
  const hex = value.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
