import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile, lstat, rm } from "node:fs/promises";
import { join, isAbsolute } from "node:path";
import { homedir } from "node:os";
import { protectDirectory, readPrivateFile } from "../runtime/system/files.mjs";
import { openSshTool, emptySshConfig, RemoteWorkspaceError, sshClientEnvironment, sshConnectionArguments, windowsHostArguments } from "../runtime/sshWorkspaceTransport.mjs";
import { parseWindowsHealth } from "../runtime/windowsHostProtocol.mjs";

import { parseConnectionCommand } from "./sshConnectionCommand.mjs";

const runFile = promisify(execFile);
const ALIAS = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,252}$/u;
const REFERENCE = /^ssh-credential:([a-f0-9-]{36})$/u;
const KEY_TYPES = new Set(["ssh-ed25519", "ssh-rsa", "ecdsa-sha2-nistp256", "ecdsa-sha2-nistp384", "ecdsa-sha2-nistp521"]);

/**
 * Uses the user's existing OpenSSH authentication in place. The app persists
 * only local reference files and a selected public host key, never private keys,
 * passwords, agent sockets or Provider authentication/configuration.
 */
export class SshConnectionService {
  constructor({ repository, referenceDirectory, configPath = join(homedir(), ".ssh", "config"), knownHostsPath = join(homedir(), ".ssh", "known_hosts"), run = runFile } = {}) {
    if (!repository || !isAbsolute(referenceDirectory ?? "") || !isAbsolute(configPath) || !isAbsolute(knownHostsPath)) {
      throw new TypeError("SSH connections require a repository and absolute local reference/config paths.");
    }
    this.repository = repository;
    this.referenceDirectory = referenceDirectory;
    this.configPath = configPath;
    this.knownHostsPath = knownHostsPath;
    this.run = run;
    this.reviewedHosts = new Map();
  }

  async listAliases() {
    let contents;
    try { contents = await readFile(this.configPath, "utf8"); }
    catch (error) {
      if (error.code === "ENOENT") return [];
      throw failure("SSH_CONFIG_UNAVAILABLE", "OpenSSH configuration is not readable.");
    }
    if (Buffer.byteLength(contents) > 1024 * 1024) throw failure("SSH_CONFIG_LIMIT", "OpenSSH configuration exceeds the supported size.");
    // Only concrete aliases from the selected file are suggested. Includes,
    // wildcard Host clauses and Match exec aren't evaluated during listing.
    return [...new Set(contents.split(/\r?\n/u).flatMap((line) => {
      const match = /^\s*Host\s+(.+?)(?:\s+#.*)?$/iu.exec(line);
      return match ? match[1].split(/\s+/u).filter((alias) => ALIAS.test(alias)) : [];
    }))].sort().slice(0, 100);
  }

  async inspectAlias(hostAlias) {
    return this.#inspectAlias(hostAlias, this.configPath, this.knownHostsPath);
  }

  async inspectCommand(command) {
    const { hostAlias, options } = parseConnectionCommand(command);
    return this.#inspectAlias(hostAlias, emptySshConfig, this.knownHostsPath, options, true);
  }

  async #inspectAlias(hostAlias, configPath, knownHostsPath, options = [], allowScan = false) {
    if (!ALIAS.test(hostAlias ?? "")) throw failure("SSH_ALIAS_INVALID", "Select a concrete OpenSSH Host alias.");
    const target = await this.#target(hostAlias, configPath, options);
    let scanned = false;
    let output;
    try {
      output = (await this.run(openSshTool("ssh-keygen"), ["-F", target.port === "22" ? target.hostname : `[${target.hostname}]:${target.port}`, "-f", knownHostsPath], commandOptions())).stdout;
    } catch (error) {
      if (error.code === "ENOENT") throw failure("SSH_CLIENT_MISSING","OpenSSH Client is unavailable.");
      if (allowScan && error.code === 1) {
        try {
          scanned = true;
          output = (await this.run(openSshTool("ssh-keyscan"), ["-T", "5", "-p", target.port, target.hostname], commandOptions())).stdout;
        } catch {
          throw failure("SSH_HOST_UNREACHABLE", "Could not read the SSH host key. Check the address and port.");
        }
      } else throw failure("SSH_TRUSTED_HOST_KEY_REQUIRED", "No trusted host key was found. Verify this host with OpenSSH before registering it.");
    }
    const keys = [];
    for (const line of output.split(/\r?\n/u)) {
      const fields = line.trim().split(/\s+/u);
      if (fields[0] === "@revoked") throw failure("SSH_HOST_KEY_REVOKED", "OpenSSH marks a matching host key as revoked.");
      if (fields.length < 3 || fields[0].startsWith("#") || fields[0].startsWith("@") || !KEY_TYPES.has(fields[1])) continue;
      if (!/^[A-Za-z0-9+/]+={0,2}$/u.test(fields[2])) continue;
      const key = Buffer.from(fields[2], "base64");
      if (key.length < 32 || key.length > 16 * 1024) continue;
      keys.push({ algorithm: fields[1], publicKey: fields[2], fingerprint: `SHA256:${createHash("sha256").update(key).digest("base64").replace(/=+$/u, "")}` });
    }
    if (!keys.length) throw failure("SSH_TRUSTED_HOST_KEY_REQUIRED", "No supported pinned public host key was found.");
    return { hostAlias, target, keys, scanned };
  }

  async testConnection(input) {
    return this.#connect(input, true);
  }

  async register(input) {
    return this.#connect(input, false);
  }

  async #probe(connection, testOnly) {
    // Never send credentials or a shell command to an unrecognized helper.
    // Only an explicit "no such subsystem" permits the legacy Unix probe.
    let result;
    try {
      result = await this.run(openSshTool("ssh"), windowsHostArguments(connection, true), commandOptions());
    } catch (error) {
      if (error.code !== 255 || !/subsystem request failed on channel \d+/i.test(error.stderr ?? "")) {
        throw failure("SSH_LOGIN_FAILED", "SSH 连接失败，请检查用户、密钥、主机指纹和远端服务。");
      }
      const command = testOnly ? "curl -q -s --noproxy '*' --max-time 2 --max-filesize 65536 http://127.0.0.1:47321/health 2>/dev/null || true" : "true";
      let stdout;
      try {
        ({ stdout } = await this.run(openSshTool("ssh"), sshConnectionArguments(connection, command), commandOptions()));
      } catch (reason) {
        if (Number.isInteger(reason.code) && reason.code > 0 && reason.code < 255) {
          throw failure("SSH_HOST_SETUP_REQUIRED", "远端未识别主机协议。Windows 请先安装并启用 Corptie SSH 主机。");
        }
        throw failure("SSH_LOGIN_FAILED", "SSH login failed. Check the user, key and host fingerprint.");
      }
      let health;
      try { health = JSON.parse(stdout); } catch { /* No readable health response. */ }
      return { serviceDetected: health?.service === "corptie-backend" };
    }
    try {
      const health = parseWindowsHealth(result.stdout);
      return { serviceDetected: true, windowsServerId: health.serverId, execution: !health.readOnly };
    } catch {
      throw failure("SSH_HOST_PROTOCOL_INVALID", "Windows 主机响应无效，请检查版本，并用 SSH 登录账户运行 Windows 主机 Enable 配置目录。");
    }
  }

  async #connect({ hostAlias, command, label, fingerprint, verifyConnection, reviewedTarget }, testOnly) {
    if (!testOnly && (typeof label !== "string" || !label.trim() || label.length > 200)) throw failure("SSH_LABEL_INVALID", "An SSH connection label is required.");
    const inspected = command !== undefined ? await this.inspectCommand(command) : await this.inspectAlias(hostAlias);
    if (reviewedTarget && ["user","hostname","port"].some(field=>reviewedTarget[field]!==inspected.target[field]))
      throw failure("SSH_HOST_IDENTITY_CHANGED","OpenSSH resolved a different host.");
    hostAlias = inspected.hostAlias;
    const key = inspected.keys.find((candidate) => candidate.fingerprint === fingerprint);
    if (!key) throw failure("SSH_HOST_KEY_CHANGED", "The reviewed host key is no longer present in known_hosts.");
    const host = [inspected.target.hostname, inspected.target.port, inspected.target.user, key.fingerprint];
    const reviewKey = JSON.stringify(host);
    if (!testOnly && reviewedTarget && !(this.reviewedHosts.get(reviewKey)?.expires > Date.now()))
      throw failure("SSH_TEST_REQUIRED","Test the connection again.");
    const id = randomUUID();
    const credentialRef = `ssh-credential:${id}`;
    const hostKeyAlias = `corptie-${id}`;
    await mkdir(this.referenceDirectory, { recursive: true, mode: 0o700 });
    const info = await lstat(this.referenceDirectory);
    if (!info.isDirectory() || (process.platform!=="win32" && (info.uid !== process.getuid() || (info.mode & 0o077) !== 0))) {
      throw failure("SSH_REFERENCE_PERMISSIONS", "SSH reference directory must be privately owned (0700).");
    }
    const guard = protectDirectory(this.referenceDirectory);
    const pinnedPath = join(this.referenceDirectory, `${id}.known_hosts`);
    const referencePath = join(this.referenceDirectory, `${id}.json`);
    const pinned = `${hostKeyAlias} ${key.algorithm} ${key.publicKey}\n`;
    try {
      await writeFile(pinnedPath, pinned, { flag: "wx", mode: 0o600 });
      let windowsServerId, execution = false;
      if (testOnly || command || verifyConnection === "yes") {
        const result = await this.#probe({ configPath: command ? emptySshConfig : this.configPath,
          knownHostsPath: pinnedPath, hostKeyAlias, hostAlias,
          options: command ? parseConnectionCommand(command).options : [] }, testOnly);
        windowsServerId = result.windowsServerId;
        execution = result.execution === true;
        if (testOnly) {
          if (this.reviewedHosts.size >= 100) this.reviewedHosts.delete(this.reviewedHosts.keys().next().value);
          this.reviewedHosts.set(reviewKey, { windowsServerId, execution, expires: Date.now() + 300_000 });
          return { connected: true, serviceDetected: result.serviceDetected };
        }
        const review = this.reviewedHosts.get(reviewKey);
        if (review && review.expires > Date.now() && (review.windowsServerId !== windowsServerId || review.execution !== execution)) {
          throw failure("SSH_HOST_IDENTITY_CHANGED", "测试后主机标识已变化，请重新测试连接。");
        }
      }
      // The repository deduplicates on hostIdentity. A saved directory grant
      // keeps its existing identity while the interactive endpoint has its own
      // pin, even with the same SSH user, host key and port.
      const identity = execution ? JSON.stringify([...host, "workspace"]) : reviewKey;
      const hostIdentity = "ssh-host:" + hash(identity);
      await writeFile(referencePath, JSON.stringify({ version: 1, hostAlias, hostKeyAlias, hostIdentity,
        command, windowsServerId, scanned: inspected.scanned, target: inspected.target, configPath: command ? emptySshConfig : this.configPath, knownHostsPath: this.knownHostsPath, pinnedHash: hash(pinned) }), { flag: "wx", mode: 0o600 });
      const connection = await this.repository.registerConnection({ connectionId: `ssh-connection:${id}`, label: label.trim(),
        hostIdentity, credentialRef, hostAlias, hostKeyAlias });
      if (connection.connectionId !== `ssh-connection:${id}`) {
        await Promise.all([rm(pinnedPath, { force: true }), rm(referencePath, { force: true })]);
        if (command || verifyConnection === "yes") {
          const saved = await this.resolve(connection.connectionId);
          if (saved.windowsServerId !== windowsServerId) {
            throw failure("SSH_HOST_IDENTITY_CHANGED", "已保存的主机类型或标识已变化，请核对后移除旧连接再添加。");
          }
        }
      }
      return connection;
    } catch (error) {
      if (error.outcome === "unknown") throw error;
      await Promise.all([rm(pinnedPath, { force: true }), rm(referencePath, { force: true })]);
      throw error;
    } finally {
      try { if (testOnly) await rm(pinnedPath, { force: true }); }
      finally { guard?.close(); }
    }
  }

  async resolve(connectionId, { fresh = false } = {}) {
    const connection = fresh ? await this.repository.connection(connectionId, { fresh: true })
      : await this.repository.connection(connectionId);
    const match = REFERENCE.exec(connection?.credentialRef ?? "");
    if (!match) throw failure("SSH_REFERENCE_UNAVAILABLE", "SSH authentication reference is unavailable.");
    const referencePath = join(this.referenceDirectory, `${match[1]}.json`);
    const knownHostsPath = join(this.referenceDirectory, `${match[1]}.known_hosts`);
    try {
      const readReference = async path=>{
        if (process.platform==="win32") return (await readPrivateFile(path,64*1024)).toString("utf8");
        const info = await lstat(path);
        if (!info.isFile() || info.uid !== process.getuid() || info.mode & 0o077 || info.size > 64 * 1024) throw new Error("unsafe reference");
        return readFile(path,"utf8");
      };
      const reference = JSON.parse(await readReference(referencePath));
      if (reference.version !== 1 || reference.hostIdentity !== connection.hostIdentity
        || reference.hostAlias !== connection.hostAlias || reference.hostKeyAlias !== connection.hostKeyAlias
        || (reference.command ? reference.configPath!==emptySshConfig : !isAbsolute(reference.configPath ?? ""))) throw new Error("reference changed");
      const pinned = await readReference(knownHostsPath);
      if (hash(pinned) !== reference.pinnedHash) throw new Error("pin changed");
      // A saved pin cannot override a later revocation or removal of trust.
      // Resolve locally on every launch; never fetch a replacement host key.
      const trustPath = reference.knownHostsPath ?? this.knownHostsPath;
      if (!isAbsolute(trustPath)) throw new Error("trust source changed");
      const options = reference.command ? parseConnectionCommand(reference.command).options : [];
      const inspected = await this.#inspectAlias(reference.hostAlias, reference.configPath, trustPath, options, reference.scanned === true);
      if (JSON.stringify(inspected.target) !== JSON.stringify(reference.target)) throw new Error("target changed");
      if (!inspected.keys.some((key) => pinned === `${reference.hostKeyAlias} ${key.algorithm} ${key.publicKey}\n`)) throw new Error("trust removed");
      return { configPath: reference.configPath, knownHostsPath, options,
        ...(reference.windowsServerId && { windowsServerId: reference.windowsServerId }),
        hostAlias: reference.hostAlias, hostKeyAlias: reference.hostKeyAlias, hostIdentity: reference.hostIdentity };
    } catch (error) {
      // A saved command may need a live key lookup. An offline host has
      // supplied no new key and has not invalidated the existing pin.
      if (fresh && error.code === "SSH_HOST_UNREACHABLE") throw error;
      throw failure("SSH_REFERENCE_CHANGED", "SSH target or reference changed. Review and register the connection again.");
    }
  }

  async #target(alias, configPath, options) {
    let output;
    try {
      output = (await this.run(openSshTool("ssh"), ["-G", "-F", configPath, "-o", "PermitLocalCommand=no", "-o", "BatchMode=yes", ...options, "--", alias], commandOptions())).stdout;
    } catch (error) {
      if (error.code === "ENOENT") throw failure("SSH_CLIENT_MISSING","OpenSSH Client is unavailable.");
      throw failure("SSH_CONFIG_INVALID", "OpenSSH could not resolve the selected alias.");
    }
    const fields = new Map(output.split(/\r?\n/u).map((line) => {
      const separator = line.indexOf(" "); return [line.slice(0, separator), line.slice(separator + 1)];
    }));
    const target = { hostname: fields.get("hostname"), port: fields.get("port"), user: fields.get("user") };
    if (!target.hostname || !target.user || !/^\d+$/u.test(target.port ?? "")
      || Number(target.port) < 1 || Number(target.port) > 65535) throw failure("SSH_CONFIG_INVALID", "OpenSSH returned an incomplete target.");
    return target;
  }
}

function commandOptions() { return { encoding: "utf8", timeout: 10_000, maxBuffer: 1024 * 1024, windowsHide: true, env: sshClientEnvironment() }; }
function hash(value) { return createHash("sha256").update(value).digest("hex"); }
function failure(code, message) { return new RemoteWorkspaceError(code, message); }
