import { COMPUTER_USE_BRIDGE_PROFILE } from "./computerUseProfiles.mjs";
import { logError } from "../utils/errorDiagnostics.mjs";
import { createMcpCredentialMigration } from "./mcpCredentialMigration.mjs";
import { createHash, randomUUID } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { access, rm, stat } from "node:fs/promises";
import { constants } from "node:fs";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import { restrictedMcpFetch } from "./restrictedMcpFetch.mjs";
import { copyLocalMcpPackage, discoverLocalMcpPackage, hashLocalMcpPackage } from "./mcpPackageDiscovery.mjs";
import { withMcpGitCheckout } from "./mcpGitSource.mjs";
import { createMcpSecretStore } from "./mcpSecretStore.mjs";

// Independent MCP installations are resources. A Session receives tools only
// after explicit Session activation through the fixed Tool Host. Legacy Role
// assignment APIs remain available solely for stored-data compatibility.
export class McpRegistryService {
  constructor({ store, dataLocation = store, timeoutMs = 10_000, packageRoot, secretStore, ephemeral = false } = {}) {
    if (!store) throw new TypeError("McpRegistryService requires a store.");
    this.store = store;
    this.dataLocation = dataLocation;
    this.timeoutMs = timeoutMs;
    this.packageRoot = resolve(packageRoot ?? join(dataLocation.dataDir ?? dataLocation.dataRoot ?? process.cwd(), "mcp-packages"));
    this.assignmentMutations = new Map();
    this.secretStore = secretStore ?? createMcpSecretStore({ dataRoot: dataLocation.dataDir ?? dataLocation.dataRoot ?? null, environmentId: dataLocation.layout?.environment ?? "production", ephemeral });
  }

  get credentialMigration() {
    return this._credentialMigration ??= createMcpCredentialMigration(this);
  }

  async initializeCredentials() { await this.secretStore.initialize?.(); }

  async #discardUncommittedCredential(reference, serverId) {
    try { await this.secretStore.delete(reference); }
    catch (error) {
      logError("mcp-registry.credential-compensation", error, { serverId });
      // Keep a durable retry when compensation fails, without replacing the
      // original registration/SQL error with a storage cleanup error.
      try { await this.#enqueueCleanup("credential_ref", reference, serverId); } catch (error) { logError("mcp-registry.enqueue-cleanup", error, { serverId }); /* original DB error wins */ }
    }
  }

  credentialMigrationReferences() { return this.store.mcpCredentialMigrationReferences(); }


  list() { return this.store.mcpList(); }

  // Startup-only resource installation: never launches a helper or implies OS permission.
  ensureBuiltinComputerUse(config) { return this.store.ensureBuiltinComputerUse(config); }

  defaultEnabledServerIds() { return this.store.mcpDefaultEnabledServerIds(); }

  get(serverId) { return this.store.mcpGet(serverId); }

  async discoverPackage(input = {}) {
    if (input?.sourceType === "git") {
      return withMcpGitCheckout(input.source, async ({ checkout, revision, source }) => {
        const discovery = await discoverLocalMcpPackage(checkout);
        return {
          sourceType: "git", source, sourceRevision: revision,
          descriptorPath: discovery.descriptorPath,
          contentHash: await hashLocalMcpPackage(discovery.sourceRoot),
          candidates: discovery.candidates
        };
      });
    }
    if (input?.sourceType !== "local") {
      throw registryError("MCP_PACKAGE_SOURCE_INVALID", "Local or Git MCP package source is required.", 400);
    }
    const discovery = await discoverLocalMcpPackage(input.source);
    return {
      sourceType: "local", source: discovery.sourceRoot,
      descriptorPath: discovery.descriptorPath,
      contentHash: await hashLocalMcpPackage(discovery.sourceRoot),
      candidates: discovery.candidates
    };
  }

  async verify(input) {
    const config = await normalizedConfig(input);
    let authenticationRequired = false;
    const remoteFetch = config.transport === "stdio" ? null : restrictedMcpFetch(config.url);
    const observedFetch = remoteFetch && (async (...args) => {
      const response = await remoteFetch(...args);
      if (response.status === 401) authenticationRequired = true;
      return response;
    });
    const client = new Client({ name: "corptie-mcp-installer", version: "1.0.0" });
    const transport = config.transport === "stdio"
      ? new StdioClientTransport({ command: config.command, args: config.args, cwd: config.cwd,
        env: { ...isolatedStdioEnv(), ...(config.env ?? {}) } })
      : config.transport === "sse"
        ? new SSEClientTransport(new URL(config.url), { fetch: observedFetch,
          requestInit: config.headers ? { headers: config.headers } : undefined })
        : new StreamableHTTPClientTransport(new URL(config.url), { fetch: observedFetch,
          requestInit: config.headers ? { headers: config.headers } : undefined });
    try {
      await timed(client.connect(transport), this.timeoutMs);
      const result = await timed(client.listTools(), this.timeoutMs);
      const tools = result?.tools;
      if (!Array.isArray(tools) || tools.length === 0) {
        throw registryError("MCP_TOOLS_EMPTY", "MCP Server did not expose tools.", 422);
      }
      if (tools.length > 256) {
        throw registryError("MCP_TOOLS_TOO_MANY", "MCP Server exposes more than 256 tools.", 422);
      }
      for (const tool of tools) {
        if (typeof tool?.name !== "string" || !tool.name.trim()
          || tool?.inputSchema?.type !== "object") {
          throw registryError("MCP_TOOL_SCHEMA_INVALID", "MCP Server returned an invalid tool schema.", 422);
        }
      }
      if (new Set(tools.map((tool) => tool.name)).size !== tools.length) {
        throw registryError("MCP_TOOL_NAME_CONFLICT", "MCP Server returned duplicate tool names.", 422);
      }
      const { headers, env, ...publicConfig } = config;
      return { ...publicConfig,
        toolCount: tools.length, toolNames: tools.map((tool) => tool.name) };
    } catch (error) {
      if (authenticationRequired) {
        throw registryError("MCP_AUTHENTICATION_REQUIRED", "MCP endpoint returned HTTP 401. Complete credentials in the native MCP configuration form, then retry verification.", 401);
      }
      logError("mcp-registry.verify", error);
      if (error?.code && String(error.code).startsWith("MCP_")) throw error;
      throw registryError("MCP_CONNECTION_FAILED", "MCP Server connection or tools/list failed.", 422);
    } finally {
      await client.close().catch((error) => { logError("mcp-registry.close", error); });
    }
  }

  async register(input) {
    const installRequestId = validatedInstallRequestId(input);
    const existing = await this.#installedForRequest(installRequestId);
    if (existing) return { ...existing, idempotentReplay: true };
    const savePending = async (config, observedAuthFailure = false) => {
      try {
        return await this.#saveVerified({ ...config, toolCount: 0, toolNames: [] }, {
          installRequestId, authorizationRequired: true, observedAuthFailure, credentialNames: ["Authorization"]
        });
      } catch (saveError) {
        const winner = await this.#installedForRequest(installRequestId);
        if (winner) return { ...winner, idempotentReplay: true };
        throw saveError;
      }
    };
    if (input.authentication === "bearer" && !input.headers && !input.env) {
      const config = await normalizedConfig(input);
      if (config.transport === "stdio") throw registryError("INVALID_INPUT", "Bearer authentication requires a remote endpoint.", 400);
      return savePending(config);
    }
    let verified;
    try { verified = await this.verify(input); }
    catch (error) {
      if (error.code !== "MCP_AUTHENTICATION_REQUIRED" || input?.headers || input?.env) throw error;
      const config = await normalizedConfig(input);
      if (config.transport === "stdio") throw error;
      return savePending(config, true);
    }
    const credentials = credentialPayload(input, verified.transport);
    const serverId = `mcp:${randomUUID()}`;
    const credentialRef = credentials ? `${serverId}:1:${randomUUID()}` : null;
    if (credentialRef) await this.secretStore.put(credentialRef, credentials);
    try {
      return await this.#saveVerified(verified, { serverId, credentialRef, installRequestId,
        credentialNames: credentials ? Object.keys(verified.transport === "stdio" ? credentials.env : credentials.headers) : [] });
    } catch (error) {
      if (error.committed === true) throw error;
      if (credentialRef) await this.#discardUncommittedCredential(credentialRef, serverId);
      const winner = await this.#installedForRequest(installRequestId);
      if (winner) return { ...winner, idempotentReplay: true };
      throw error;
    }
  }

  async registerPackage(input = {}) {
    const installRequestId = validatedInstallRequestId(input);
    const existing = await this.#installedForRequest(installRequestId);
    if (existing) return { ...existing, idempotentReplay: true };
    if (!["local", "git"].includes(input?.sourceType) || typeof input.serverName !== "string"
      || !/^[a-f0-9]{64}$/.test(input.expectedContentHash ?? "")) {
      throw registryError("MCP_PACKAGE_SOURCE_INVALID", "MCP package, content hash and Server selection are required.", 400);
    }
    if (input.sourceType === "git") {
      if (!/^[a-f0-9]{40,64}$/.test(input.expectedSourceRevision ?? "")) {
        throw registryError("MCP_GIT_REVISION_INVALID", "Expected Git revision is required.", 400);
      }
      return withMcpGitCheckout(input.source, async ({ checkout, revision, source }) => {
        if (revision !== input.expectedSourceRevision) {
          throw registryError("MCP_PACKAGE_CHANGED", "Git package revision changed after discovery; discover again.", 409);
        }
        return this.#registerCopiedPackage(input, {
          sourceRoot: checkout, sourceKind: "git_package", sourceLocator: source,
          sourceRevision: revision
        });
      });
    }
    const discovered = await discoverLocalMcpPackage(input.source);
    return this.#registerCopiedPackage(input, {
      sourceRoot: discovered.sourceRoot, sourceKind: "local_package", sourceLocator: discovered.sourceRoot
    });
  }

  async #registerCopiedPackage(input, source) {
    const serverId = `mcp:${randomUUID()}`;
    const installRequestId = validatedInstallRequestId(input);
    const destination = join(this.packageRoot, serverId.slice(4));
    try {
      const copied = await copyLocalMcpPackage(source.sourceRoot, destination);
      if (copied.contentHash !== input.expectedContentHash) {
        throw registryError("MCP_PACKAGE_CHANGED", "MCP package contents changed after discovery; discover again.", 409);
      }
      if (!Object.hasOwn(copied.servers, input.serverName)) {
        throw registryError("MCP_PACKAGE_CHANGED", "Selected MCP Server changed during installation.", 409);
      }
      const config = await packageServerConfig(destination, input.serverName, copied.servers[input.serverName], input);
      const verified = await this.verify(config);
      const credentials = credentialPayload(config, verified.transport);
      const credentialRef = credentials ? `${serverId}:1:${randomUUID()}` : null;
      if (credentialRef) await this.secretStore.put(credentialRef, credentials);
      try {
        return await this.#saveVerified(verified, {
          serverId,
          sourceKind: source.sourceKind,
          sourceLocator: source.sourceLocator,
          sourceRevision: source.sourceRevision ?? null,
          packageRoot: destination,
          packageHash: copied.contentHash,
          descriptorPath: copied.descriptorPath,
          installRequestId,
          credentialRef,
          credentialNames: Object.keys(credentials?.[verified.transport === "stdio" ? "env" : "headers"] ?? {})
        });
      } catch (error) {
        if (error.committed === true) throw error;
      if (credentialRef) await this.#discardUncommittedCredential(credentialRef, serverId);
        throw error;
      }
    } catch (error) {
      if (error.committed === true) throw error;
      await rm(destination, { recursive: true, force: true });
      const winner = await this.#installedForRequest(installRequestId);
      if (winner) return { ...winner, idempotentReplay: true };
      throw error;
    }
  }

  #installedForRequest(installRequestId) { return this.store.mcpInstalledForRequest(installRequestId); }

  listPackageVersions(serverId) { return this.store.mcpListPackageVersions(serverId); }

  #enqueueCleanup(kind, target, serverId) { return this.store.mcpEnqueueCleanup(kind, target, serverId); }


  async drainCleanup({ serverId, limit = 64 } = {}) {
    const rows = await this.store.mcpCleanupRows(serverId ?? null, limit);
    for (const row of rows) {
      try {
        if (row.cleanup_kind === "package_path") {
          assertManagedPackagePath(this.packageRoot, row.server_id, row.target);
          const stillReferenced = await this.store.mcpPackageReferenced(row.target);
          if (!stillReferenced) await rm(row.target, { recursive: true, force: true });
        } else if (row.cleanup_kind === "credential_ref") {
          const stillReferenced = await this.store.mcpCredentialReferenced(row.target);
          if (!stillReferenced) await this.secretStore.delete(row.target);
        } else throw registryError("MCP_CLEANUP_INVALID", "MCP cleanup item is invalid.", 409);
        await this.store.mcpFinishCleanup(row.cleanup_kind, row.target);
      } catch (error) {
        logError("mcp-registry.cleanup", error);
        await this.store.mcpRetryCleanup(row.cleanup_kind, row.target);
      }
    }
    return this.store.mcpCleanupCount(serverId ?? null);
  }

  async updatePackage(serverId, input = {}) {
    const current = await this.store.readMcpInstallationForUpdate(serverId);
    if (!current) throw registryError("MCP_SERVER_NOT_FOUND", "MCP Server not found.", 404);
    if (current.sourceKind === "direct") {
      throw registryError("MCP_PACKAGE_REQUIRED", "MCP Server was not installed from a package.", 409);
    }
    if (!Number.isSafeInteger(input.expectedConfigRevision)
      || input.expectedConfigRevision !== current.configRevision) {
      throw registryError("MCP_CONFIG_STALE", "MCP Server configuration changed; reload before updating.", 409);
    }
    if (!["local", "git"].includes(input.sourceType) || typeof input.serverName !== "string"
      || !/^[a-f0-9]{64}$/.test(input.expectedContentHash ?? "")
      || (input.clearCredentials != null && input.clearCredentials !== true)) {
      throw registryError("MCP_PACKAGE_SOURCE_INVALID", "Package source, selected Server, content hash and valid options are required.", 400);
    }
    if (input.sourceType === "git") {
      if (!/^[a-f0-9]{40,64}$/.test(input.expectedSourceRevision ?? "")) {
        throw registryError("MCP_GIT_REVISION_INVALID", "Expected Git revision is required.", 400);
      }
      return withMcpGitCheckout(input.source, async ({ checkout, revision, source }) => {
        if (revision !== input.expectedSourceRevision) {
          throw registryError("MCP_PACKAGE_CHANGED", "Git package revision changed after discovery; discover again.", 409);
        }
        return this.#updateCopiedPackage(serverId, current, input, {
          sourceRoot: checkout, sourceKind: "git_package", sourceLocator: source, sourceRevision: revision
        });
      });
    }
    const discovered = await discoverLocalMcpPackage(input.source);
    return this.#updateCopiedPackage(serverId, current, input, {
      sourceRoot: discovered.sourceRoot, sourceKind: "local_package", sourceLocator: discovered.sourceRoot,
      sourceRevision: null
    });
  }

  async #updateCopiedPackage(serverId, current, input, source) {
    const destination = join(this.packageRoot,
      `${serverId.slice(4)}-v${current.configRevision + 1}-${randomUUID()}`);
    let credentialRef = null;
    let wroteCredentials = false;
    try {
      const copied = await copyLocalMcpPackage(source.sourceRoot, destination);
      if (copied.contentHash !== input.expectedContentHash
        || !Object.hasOwn(copied.servers, input.serverName)) {
        throw registryError("MCP_PACKAGE_CHANGED", "MCP package changed after discovery; discover again.", 409);
      }
      const explicitCredential = input.env != null || input.headers != null;
      let retainedCredentials = null;
      if (!explicitCredential && !input.clearCredentials && current.credentialRef) {
        retainedCredentials = this.secretStore.get(current.credentialRef);
        if (!retainedCredentials) {
          throw registryError("MCP_CREDENTIAL_MISSING", "MCP Server credential is unavailable.", 503);
        }
      }
      const installation = { ...input, ...(retainedCredentials ?? {}) };
      const config = await packageServerConfig(destination, input.serverName,
        copied.servers[input.serverName], installation);
      const verified = await this.verify(config);
      const credentials = credentialPayload(config, verified.transport);
      credentialRef = credentials
        ? (explicitCredential ? `${serverId}:${current.configRevision + 1}:${randomUUID()}` : current.credentialRef)
        : null;
      wroteCredentials = Boolean(credentialRef && credentialRef !== current.credentialRef);
      if (wroteCredentials) await this.secretStore.put(credentialRef, credentials);
      const now = new Date().toISOString();
      await this.store.mcpReplacePackage({ serverId, current, verified, now, credentialRef,
        credentialNames: Object.keys(credentials?.[verified.transport === "stdio" ? "env" : "headers"] ?? {}),
        retireCredential: current.credentialRef !== credentialRef,
        source: { kind: source.sourceKind, locator: source.sourceLocator, revision: source.sourceRevision ?? null,
          root: destination, hash: copied.contentHash, descriptorPath: copied.descriptorPath } });
    } catch (error) {
      if (error.committed === true) throw error;
      if (wroteCredentials) {
        await this.#discardUncommittedCredential(credentialRef, serverId);
      }
      await rm(destination, { recursive: true, force: true });
      throw error;
    }
    const cleanupPending = (await this.drainCleanup({ serverId })) > 0;
    return { ...await this.get(serverId), cleanupPending };
  }

  async rollbackPackage(serverId, input = {}) {
    const current = await this.store.readMcpInstallationForUpdate(serverId);
    if (!current) throw registryError("MCP_SERVER_NOT_FOUND", "MCP Server not found.", 404);
    if (current.sourceKind === "direct") {
      throw registryError("MCP_PACKAGE_REQUIRED", "MCP Server was not installed from a package.", 409);
    }
    if (!Number.isSafeInteger(input.expectedConfigRevision)
      || input.expectedConfigRevision !== current.configRevision) {
      throw registryError("MCP_CONFIG_STALE", "MCP Server configuration changed; reload before rolling back.", 409);
    }
    if (!Number.isSafeInteger(input.targetRevision) || input.targetRevision < 1) {
      throw registryError("MCP_PACKAGE_VERSION_INVALID", "A retained package revision is required.", 400);
    }
    const target = await this.store.mcpRetainedVersion(serverId, input.targetRevision);
    if (!target) throw registryError("MCP_PACKAGE_VERSION_NOT_FOUND", "Retained package revision not found.", 404);
    assertManagedPackagePath(this.packageRoot, serverId, target.package_root);
    try {
      if (!(await stat(target.package_root)).isDirectory()) throw new Error("not a directory");
    } catch (error) {
      logError("mcp-registry.retained-package", error, { serverId });
      throw registryError("MCP_PACKAGE_VERSION_MISSING", "Retained package files are unavailable.", 409);
    }
    const explicitCredentials = input.headers != null || input.env != null;
    const supplied = credentialPayload(input, target.transport);
    let credentials = supplied;
    let credentialRef = null;
    if (!explicitCredentials && target.credential_ref) {
      credentials = this.secretStore.get(target.credential_ref);
      credentialRef = target.credential_ref;
    }
    if (!explicitCredentials && !credentials && current.credentialRef
      && current.transport === target.transport) {
      credentials = this.secretStore.get(current.credentialRef);
      credentialRef = current.credentialRef;
    }
    if (!explicitCredentials && target.credential_ref && !credentials) {
      throw registryError("MCP_CREDENTIAL_MISSING", "Retained MCP Server credential is unavailable.", 503);
    }
    const requiredNames = JSON.parse(target.credential_names_json ?? "[]");
    if (requiredNames.some((name) => !credentials?.[target.transport === "stdio" ? "env" : "headers"]?.[name])) {
      throw registryError("MCP_PACKAGE_CREDENTIAL_REQUIRED", "Provide credentials for the retained package revision.", 400);
    }
    const candidate = target.transport === "stdio"
      ? { name: target.name, transport: target.transport, command: target.command,
        args: JSON.parse(target.args_json), cwd: target.cwd,
        ...(credentials?.env ? { env: credentials.env } : {}) }
      : { name: target.name, transport: target.transport, url: target.url,
        ...(credentials?.headers ? { headers: credentials.headers } : {}) };
    const verified = await this.verify(candidate);
    const wroteCredentials = Boolean(explicitCredentials && supplied);
    if (wroteCredentials) {
      credentialRef = `${serverId}:${current.configRevision + 1}:${randomUUID()}`;
      await this.secretStore.put(credentialRef, supplied);
    } else if (!credentials) credentialRef = null;
    const now = new Date().toISOString();
    try {
      await this.store.mcpReplacePackage({ serverId, current, verified, now, credentialRef,
        credentialNames: Object.keys(credentials?.[target.transport === "stdio" ? "env" : "headers"] ?? {}),
        retireCredential: wroteCredentials,
        source: { kind: target.source_kind, locator: target.source_locator, revision: target.source_revision,
          root: target.package_root, hash: target.package_hash, descriptorPath: target.descriptor_path } });
    } catch (error) {
      if (error.committed === true) throw error;
      if (wroteCredentials) {
        await this.#discardUncommittedCredential(credentialRef, serverId);
      }
      throw error;
    }
    const cleanupPending = (await this.drainCleanup({ serverId })) > 0;
    return { ...await this.get(serverId), cleanupPending };
  }

  #saveVerified(verified, metadata = {}) { return this.store.mcpSaveVerified(verified, metadata); }

  async updateConfig(serverId, input = {}) {
    const current = await this.store.readMcpInstallationForUpdate(serverId);
    if (!current) throw registryError("MCP_SERVER_NOT_FOUND", "MCP Server not found.", 404);
    if (current.builtin) throw registryError("MCP_BUILTIN_CONFIG_MANAGED", "The built-in runtime is managed by Corptie. Use its enable toggle instead.", 409);
    if (current.sourceKind !== "direct") {
      throw registryError("MCP_PACKAGE_UPDATE_UNSUPPORTED", "Package MCP Servers must be rescanned before updating.", 409);
    }
    if (!input || typeof input !== "object" || Array.isArray(input)
      || Object.keys(input).some((key) => !["expectedConfigRevision", "name", "transport", "url",
        "command", "args", "cwd", "headers", "env", "clearCredentials"].includes(key))) {
      throw registryError("INVALID_INPUT", "MCP configuration update contains unsupported fields.", 400);
    }
    if (!Number.isSafeInteger(input.expectedConfigRevision)
      || input.expectedConfigRevision !== current.configRevision) {
      throw registryError("MCP_CONFIG_STALE", "MCP Server configuration changed; reload before updating.", 409);
    }
    const transport = input.transport ?? current.transport;
    if (input.clearCredentials != null && input.clearCredentials !== true) {
      throw registryError("INVALID_INPUT", "clearCredentials must be true when provided.", 400);
    }
    if (input.clearCredentials && (input.headers != null || input.env != null)) {
      throw registryError("INVALID_INPUT", "Cannot clear and replace credentials together.", 400);
    }
    if ((transport === "stdio" && (input.url != null || input.headers != null))
      || (transport !== "stdio" && [input.command, input.args, input.cwd, input.env].some((value) => value != null))) {
      throw registryError("INVALID_INPUT", "MCP configuration mixes remote and local fields.", 400);
    }
    const sameTransport = transport === current.transport;
    const replacementCredentials = credentialPayload(input, transport);
    const retainedCredentials = sameTransport && current.credentialRef && !input.clearCredentials && !replacementCredentials
      ? this.secretStore.get(current.credentialRef) : null;
    if (sameTransport && current.credentialRef && !input.clearCredentials && !replacementCredentials && !retainedCredentials) {
      throw registryError("MCP_CREDENTIAL_MISSING", "MCP Server credential is unavailable.", 503);
    }
    const credentials = input.clearCredentials ? null : replacementCredentials ?? retainedCredentials;
    const candidate = transport === "stdio"
      ? { name: input.name ?? current.name, transport,
        runtimeProfile: sameTransport ? current.runtimeProfile : null,
        command: input.command ?? (sameTransport ? current.command : undefined),
        args: input.args ?? (sameTransport ? current.args : undefined),
        cwd: input.cwd ?? (sameTransport ? current.cwd : undefined),
        ...(credentials?.env ? { env: credentials.env } : {}) }
      : { name: input.name ?? current.name, transport,
        url: input.url ?? (sameTransport ? current.url : undefined),
        ...(credentials?.headers ? { headers: credentials.headers } : {}) };
    const verified = await this.verify(candidate);
    const credentialRef = credentials
      ? (replacementCredentials || !sameTransport
        ? `${serverId}:${current.configRevision + 1}:${randomUUID()}` : current.credentialRef)
      : null;
    const wroteCredentials = credentialRef && credentialRef !== current.credentialRef;
    if (wroteCredentials) await this.secretStore.put(credentialRef, credentials);
    const now = new Date().toISOString();
    try {
      await this.store.mcpReplaceConfig({ serverId, current, verified, credentialRef, now,
        credentialNames: Object.keys(credentials?.[transport === "stdio" ? "env" : "headers"] ?? {}) });
    } catch (error) {
      if (error.committed === true) throw error;
      if (wroteCredentials) {
        await this.#discardUncommittedCredential(credentialRef, serverId);
      }
      throw error;
    }
    const cleanupPending = (await this.drainCleanup({ serverId })) > 0;
    return { ...await this.get(serverId), cleanupPending };
  }

  async checkInstallation(serverId, expectedConfigRevision) {
    const server = await this.store.readMcpInstallationForUpdate(serverId);
    if (!server) throw registryError("MCP_SERVER_NOT_FOUND", "MCP Server not found.", 404);
    if (expectedConfigRevision !== undefined && expectedConfigRevision !== server.configRevision)
      throw registryError("MCP_CONFIG_STALE", "Configuration changed before check.", 409);
    if (server.lastCheckStatus === "authentication_required" && !server.credentialRef) return this.get(serverId);
    let credentials;
    try { credentials = server.credentialRef ? this.secretStore.get(server.credentialRef) : null; }
    catch (error) { logError("mcp-registry.credentials", error, { serverId }); credentials = null; }
    const config = server.transport === "stdio"
      ? { name: server.name, transport: server.transport, command: server.command,
        args: server.args, cwd: server.cwd, ...(credentials?.env ? { env: credentials.env } : {}) }
      : { name: server.name, transport: server.transport, url: server.url,
        ...(credentials?.headers ? { headers: credentials.headers } : {}) };
    const checkedAt = new Date().toISOString();
    try {
      if (server.credentialRef && !credentials) {
        throw registryError("MCP_CREDENTIAL_MISSING", "MCP Server credential is unavailable.", 503);
      }
      const verified = await this.verify(config);
      await this.store.mcpRecordCheckSuccess(serverId, checkedAt, verified, server.configRevision);
    } catch (error) {
      if (error?.code === "MCP_CONFIG_STALE") throw error;
      logError("mcp-registry.check", error, { serverId });
      const safeCode = ["MCP_CONNECTION_FAILED", "MCP_RUNTIME_TIMEOUT", "MCP_TOOLS_EMPTY",
        "MCP_TOOLS_TOO_MANY", "MCP_TOOL_SCHEMA_INVALID", "MCP_TOOL_NAME_CONFLICT",
        "MCP_CREDENTIAL_MISSING"].includes(error?.code)
        ? error.code : "MCP_CONNECTION_FAILED";
      await this.store.mcpRecordCheckFailure(serverId, checkedAt, safeCode, server.configRevision);
    }
    return this.get(serverId);
  }

  setEnabled(serverId, enabled) { return this.store.mcpSetEnabled(serverId, enabled); }

  listForAgent(agentId) { return this.store.mcpListForAgent(agentId); }

  assignmentDetailsForAgent(agentId) { return this.store.mcpAssignmentDetailsForAgent(agentId); }

  setAssignment(agentId, serverId, assigned, options = {}) {
    const pending = (this.assignmentMutations.get(serverId) ?? Promise.resolve())
      .then(() => this.#setAssignment(agentId, serverId, assigned, options));
    const tail = pending.catch(() => {});
    this.assignmentMutations.set(serverId, tail);
    void tail.then(() => { if (this.assignmentMutations.get(serverId) === tail) this.assignmentMutations.delete(serverId); });
    return pending;
  }

  async #setAssignment(agentId, serverId, assigned, options) {
    if (!await this.store.getAgent(agentId)) throw registryError("AGENT_NOT_FOUND", "Agent not found.", 404);
    const server = await this.store.readMcpInstallationForUpdate(serverId);
    if (!server) throw registryError("MCP_SERVER_NOT_FOUND", "MCP Server not found.", 404);
    if (!options || typeof options !== "object" || Array.isArray(options)
      || Object.keys(options).some((key) => !["headers", "env", "clearCredentials", "toolAllowlist"].includes(key))
      || (options.clearCredentials != null && options.clearCredentials !== true)
      || (options.clearCredentials && (options.headers != null || options.env != null))) {
      throw registryError("INVALID_INPUT", "MCP assignment credential options are invalid.", 400);
    }
    if (!assigned && Object.keys(options).length) {
      throw registryError("INVALID_INPUT", "Unassignment cannot replace credentials.", 400);
    }
    const replacement = assigned ? credentialPayload(options, server.transport) : null;
    const existing = await this.store.mcpAssignment(agentId, serverId);
    const toolAllowlist = Object.hasOwn(options, "toolAllowlist")
      ? normalizedToolAllowlist(options.toolAllowlist, server.observedToolNames)
      : existing?.tool_allowlist_json === null || !existing ? null
        : JSON.parse(existing.tool_allowlist_json);
    const toolAllowlistJson = toolAllowlist === null ? null : JSON.stringify(toolAllowlist);
    const credentialRef = replacement
      ? `${serverId}:${(existing?.credential_revision ?? 0) + 1}:${randomUUID()}`
      : !assigned || options.clearCredentials ? null : existing?.credential_ref ?? null;
    const credentialNames = replacement
      ? Object.keys(replacement[server.transport === "stdio" ? "env" : "headers"])
      : !assigned || options.clearCredentials ? [] : JSON.parse(existing?.credential_names_json ?? "[]");
    const changed = assigned !== Boolean(existing) || credentialRef !== (existing?.credential_ref ?? null)
      || (assigned && toolAllowlistJson !== (existing?.tool_allowlist_json ?? null));
    if (!changed) return { agentId, serverId, assigned, hasOwnCredentials: Boolean(credentialRef),
      credentialNames, toolAllowlist, changed: false };
    if (replacement) await this.secretStore.put(credentialRef, replacement);
    try {
      await this.store.mcpUpdateAssignment({ agentId, serverId, assigned, existing: existing ?? null,
        credentialRef, credentialNames, toolAllowlistJson, replacement: Boolean(replacement), configRevision: server.configRevision });
    } catch (error) {
      if (error.committed === true) throw error;
      if (replacement) {
        await this.#discardUncommittedCredential(credentialRef, serverId);
      }
      throw error;
    }
    if (existing?.credential_ref && existing.credential_ref !== credentialRef) {
      void this.drainCleanup({ serverId }).catch(() => {});
    }
    return { agentId, serverId, assigned, hasOwnCredentials: Boolean(assigned && credentialRef),
      credentialNames: assigned ? credentialNames : [], toolAllowlist: assigned ? toolAllowlist : null,
      changed: true };
  }

  deletionImpact(serverId) { return this.store.mcpDeletionImpact(serverId); }

  recordRuntimeEvent(input) { return this.store.mcpRecordRuntimeEvent(input); }


  runtimeEvents(serverId, limit = 50) { return this.store.mcpRuntimeEvents(serverId, limit); }

  latestRuntimeEvent(serverId, stage, logicalSessionId = null) { return this.store.mcpLatestRuntimeEvent(serverId, stage, logicalSessionId); }

  async remove(serverId, expectedRevision) {
    const removed = await this.store.mcpRemove(serverId, this.packageRoot, expectedRevision);
    const cleanupPending = (await this.drainCleanup({ serverId })) > 0;
    return { serverId, removed, cleanupPending };
  }

  // Production routing: installation is global; only explicit Session choices
  // grant visibility. Filter before reading credentials or constructing a client.
  async serversForSession(reference, preferences, sessionPreferences) {
    if (!reference || !preferences) return {};
    const enabled = new Set((sessionPreferences ?? await preferences.preferences(reference)).enabledMcpServerIds);
    const rows = (await this.store.mcpEnabledServerRows()).filter(row => enabled.has(row.server_id));
    return this.#runtimeServers(rows);
  }

  async installationRevision() {
    const rows = await this.store.mcpInstallationRevisionRows();
    return rows.length === 0 ? "none"
      : createHash("sha256").update(JSON.stringify({ rows,
        credentialStorageRevision: this.secretStore.revision?.() ?? 0 })).digest("hex");
  }

  // Compatibility inspection for historical assignment migrations. The Session
  // gateway must use serversForSession, never this legacy Role projection.
  async serversForAgent(agentId) {
    if (!await this.store.getAgent(agentId)) return {};
    const rows = await this.store.mcpAgentServerRows(agentId);
    return this.#runtimeServers(rows);
  }

  #runtimeServers(rows) {
    return Object.fromEntries(rows.map((row) => {
      const selectedRef = row.assignment_credential_ref ?? row.credential_ref;
      const toolAllowlist = row.tool_allowlist_json === null ? null : JSON.parse(row.tool_allowlist_json);
      let credentials, storageError;
      try { credentials = selectedRef ? this.secretStore.get(selectedRef) : null; }
      catch (error) { logError("mcp-registry.assignment-credentials", error, { serverId: row.server_id }); credentials = null; storageError = error.code ?? "MCP_CREDENTIAL_STORAGE_UNAVAILABLE"; }
      const unavailableCode = selectedRef && !credentials ? storageError ?? "MCP_CREDENTIAL_MISSING" : null;
      return [serverKey(row.server_id), row.transport === "stdio"
        ? { serverId: row.server_id, type: "stdio", command: row.command, args: JSON.parse(row.args_json), cwd: row.cwd,
          env: { ...isolatedStdioEnv(), ...(credentials?.env ?? {}) }, isolatedEnv: true,
          displayName: row.name, observationRevision: row.verified_at, runtimeProfile: row.runtime_profile,
          credentialVersion: `${selectedRef ?? "none"}:${this.secretStore.revision?.() ?? 0}`, toolAllowlist, unavailableCode }
        : { serverId: row.server_id, type: row.transport, url: row.url, headers: credentials?.headers,
          displayName: row.name, observationRevision: row.verified_at, runtimeProfile: row.runtime_profile,
          credentialVersion: `${selectedRef ?? "none"}:${this.secretStore.revision?.() ?? 0}`, toolAllowlist, unavailableCode }];
    }));
  }

  async assignmentRevisionForAgent(agentId) {
    if (!await this.store.getAgent(agentId)) return "none";
    const rows = await this.store.mcpAgentRevisionRows(agentId);
    return rows.length === 0 ? "none"
      : createHash("sha256").update(JSON.stringify({ rows, credentialStorageRevision: this.secretStore.revision?.() ?? 0 })).digest("hex");
  }
}

async function normalizedConfig(input = {}) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw registryError("INVALID_INPUT", "MCP Server configuration must be an object.", 400);
  }
  if (input.runtimeProfile != null && (input.runtimeProfile !== COMPUTER_USE_BRIDGE_PROFILE || input.transport !== "stdio")) {
    throw registryError("MCP_RUNTIME_PROFILE_INVALID", "Unsupported desktop MCP runtime profile.", 400);
  }
  const name = typeof input.name === "string" ? input.name.trim() : "";
  const transport = ["sse", "http", "stdio"].includes(input.transport) ? input.transport : null;
  if (!name || name.length > 120 || !transport) {
    throw registryError("INVALID_INPUT", "A name and supported transport are required.", 400);
  }
  if (transport === "stdio") {
    if (input.headers != null) throw registryError("INVALID_INPUT", "Local MCP cannot use HTTP headers.", 400);
    const env = credentialFields(input.env, "env");
    const command = typeof input.command === "string" ? input.command.trim() : "";
    const cwd = typeof input.cwd === "string" ? input.cwd.trim() : "";
    const args = input.args ?? [];
    if (!isAbsolute(command) || !isAbsolute(cwd) || !Array.isArray(args)
      || args.length > 32 || args.some((arg) => typeof arg !== "string" || arg.includes("\0"))) {
      throw registryError("MCP_COMMAND_INVALID", "Local MCP requires an absolute executable, working directory and up to 32 string arguments.", 400);
    }
    try {
      await access(command, constants.X_OK);
      if (!(await stat(cwd)).isDirectory()) throw new Error("not a directory");
    } catch (error) {
      logError("mcp-registry.local-command", error);
      throw registryError("MCP_COMMAND_INVALID", "Local MCP executable or working directory is unavailable.", 400);
    }
    return { name, transport, command, args, cwd, ...(env ? { env } : {}),
      ...(input.runtimeProfile ? { runtimeProfile: input.runtimeProfile } : {}) };
  }
  if (input.command != null || input.args != null || input.cwd != null || input.env != null) {
    throw registryError("INVALID_INPUT", "Remote MCP configuration cannot include a local command.", 400);
  }
  const headers = credentialFields(input.headers, "headers");
  let parsed;
  try { parsed = new URL(input.url); } catch { /* handled below */ }
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(parsed?.hostname);
  if (!parsed || (parsed.protocol !== "https:" && !(loopback && parsed.protocol === "http:"))
    || parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw registryError("MCP_URL_INVALID", "Use an HTTPS URL, or HTTP on local loopback, without embedded credentials or query parameters.", 400);
  }
  return { name, transport, url: parsed.href, ...(headers ? { headers } : {}) };
}

function credentialFields(value, kind) {
  if (value == null) return null;
  if (typeof value !== "object" || Array.isArray(value)
    || Object.keys(value).length > 16
    || Object.entries(value).some(([key, secret]) => kind === "env"
      ? !/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || typeof secret !== "string" || secret.includes("\0")
      : !/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(key) || typeof secret !== "string"
        || /[\r\n]/.test(secret))
    || Buffer.byteLength(JSON.stringify(value)) > 16 * 1024) {
    throw registryError("MCP_CREDENTIALS_INVALID", "MCP credential fields are invalid or too large.", 400);
  }
  return Object.keys(value).length ? value : null;
}

function credentialPayload(input, transport) {
  if (transport === "stdio") {
    if (input.headers != null) {
      throw registryError("INVALID_INPUT", "Stdio MCP credentials cannot include HTTP headers.", 400);
    }
    const env = credentialFields(input.env, "env");
    return env ? { env } : null;
  }
  if (input.env != null) {
    throw registryError("INVALID_INPUT", "Remote MCP credentials cannot include environment variables.", 400);
  }
  const headers = credentialFields(input.headers, "headers");
  return headers ? { headers } : null;
}

function normalizedToolAllowlist(value, observedToolNames) {
  if (value === null) return null;
  const observed = new Set(observedToolNames ?? []);
  if (!Array.isArray(value) || value.length > 256
    || value.some((name) => typeof name !== "string" || !name
      || name.length > 256 || !observed.has(name))
    || new Set(value).size !== value.length) {
    throw registryError("MCP_TOOL_ALLOWLIST_INVALID",
      "MCP tool allowlist must contain distinct currently observed tool names.", 400);
  }
  return [...value].sort();
}

async function packageServerConfig(root, name, input, installation = {}) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw registryError("MCP_PACKAGE_CONFIG_INVALID", "Package Server configuration is invalid.", 400);
  }
  const transport = String(input.type ?? (input.url ? "http" : "stdio")).toLowerCase();
  if (transport !== "stdio") {
    if (installation.env != null || input.env != null) {
      throw registryError("MCP_PACKAGE_CONFIG_INVALID", "Remote package Server cannot use environment variables.", 400);
    }
    const headers = credentialFields(installation.headers, "headers");
    requirePackageCredentials(input.headers, headers);
    return { name, transport, url: input.url, ...(headers ? { headers } : {}) };
  }
  if (installation.headers != null || input.headers != null) {
    throw registryError("MCP_PACKAGE_CONFIG_INVALID", "Stdio package Server cannot use HTTP headers.", 400);
  }
  const env = credentialFields(installation.env, "env");
  requirePackageCredentials(input.env, env);
  const command = await packageCommand(root, input.command);
  const args = [];
  if (input.args != null && !Array.isArray(input.args)) {
    throw registryError("MCP_PACKAGE_CONFIG_INVALID", "Package Server arguments must be an array.", 400);
  }
  for (const argument of input.args ?? []) {
    if (typeof argument !== "string") {
      throw registryError("MCP_PACKAGE_CONFIG_INVALID", "Package Server arguments must be strings.", 400);
    }
    args.push(await packageArgument(root, argument));
  }
  const cwd = input.cwd == null ? root : packagePath(root, input.cwd);
  if (!(await stat(cwd)).isDirectory()) {
    throw registryError("MCP_PACKAGE_CONFIG_INVALID", "Package Server working directory is invalid.", 400);
  }
  return { name, transport, command, args, cwd, ...(env ? { env } : {}) };
}

function requirePackageCredentials(declared, supplied) {
  if (declared == null) return;
  if (typeof declared !== "object" || Array.isArray(declared)
    || Object.keys(declared).some((name) => typeof supplied?.[name] !== "string" || !supplied[name])) {
    throw registryError("MCP_PACKAGE_CREDENTIAL_REQUIRED", "Provide each credential declared by the selected MCP Server.", 400);
  }
}

async function packageCommand(root, raw) {
  if (typeof raw !== "string" || !raw.trim()) {
    throw registryError("MCP_PACKAGE_CONFIG_INVALID", "Package Server command is required.", 400);
  }
  const value = raw.trim();
  if (value.includes("/") || value.includes("${")) {
    const path = packagePath(root, value);
    await access(path, constants.X_OK);
    return path;
  }
  for (const directory of String(process.env.PATH ?? "").split(":")) {
    if (!directory || !isAbsolute(directory)) continue;
    const path = join(directory, value);
    try {
      await access(path, constants.X_OK);
      if ((await stat(path)).isFile()) return path;
    } catch { /* try next PATH entry */ }
  }
  throw registryError("MCP_PACKAGE_COMMAND_MISSING", "Package Server executable was not found on PATH.", 400);
}

async function packageArgument(root, raw) {
  if (raw.includes("${")) return packagePath(root, raw);
  if (raw.startsWith("./") || raw.startsWith("../")) return packagePath(root, raw);
  if (raw && !raw.startsWith("-") && !isAbsolute(raw)) {
    const candidate = join(root, raw);
    try { if ((await stat(candidate)).isFile()) return candidate; } catch { /* ordinary value */ }
  }
  return raw;
}

function packagePath(root, raw) {
  if (typeof raw !== "string" || !raw.trim()) {
    throw registryError("MCP_PACKAGE_CONFIG_INVALID", "Package Server path is invalid.", 400);
  }
  const substituted = raw.replaceAll("${PLUGIN_ROOT}", root).replaceAll("${SKILL_ROOT}", root);
  if (substituted.includes("${")) {
    throw registryError("MCP_PACKAGE_CONFIG_INVALID", "Package Server path contains an unsupported placeholder.", 400);
  }
  const path = resolve(root, substituted);
  const rel = relative(root, path);
  if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw registryError("MCP_PACKAGE_PATH_OUTSIDE", "Package Server path escapes its installed root.", 400);
  }
  return path;
}


function assertManagedPackagePath(root, serverId, path) {
  const name = basename(path);
  const identity = serverId.slice(4);
  if (resolve(path) !== join(root, name)
    || (name !== identity && !new RegExp(`^${identity}-v[1-9][0-9]*-[a-f0-9-]{36}$`).test(name))) {
    throw registryError("MCP_PACKAGE_LOCATION_INVALID", "Managed MCP package location is invalid.", 409);
  }
}

function isolatedStdioEnv() {
  return Object.fromEntries(["PATH", "TMPDIR", "LANG"].filter((key) => process.env[key])
    .map((key) => [key, process.env[key]]));
}

function serverKey(serverId) {
  return `standalone_${serverId.slice(4).replaceAll("-", "")}`;
}

function validatedInstallRequestId(input) {
  const value = input?.installRequestId;
  if (value == null) return null;
  if (typeof value !== "string" || !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(value)) {
    throw registryError("MCP_INSTALL_REQUEST_INVALID", "Install request ID must be a UUID.", 400);
  }
  return value.toLowerCase();
}

function timed(promise, timeoutMs) {
  let timer;
  return Promise.race([promise, new Promise((_, reject) => {
    timer = setTimeout(() => reject(registryError("MCP_RUNTIME_TIMEOUT", "MCP verification timed out.", 504)), timeoutMs);
  })]).finally(() => clearTimeout(timer));
}

function registryError(code, message, statusCode) {
  const error = new Error(message);
  error.code = code;
  error.statusCode = statusCode;
  return error;
}
