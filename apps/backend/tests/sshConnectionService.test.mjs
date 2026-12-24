import test from "node:test";
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, readdir, readFile, writeFile, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { SshConnectionService } from "../src/application/sshConnectionService.mjs";
import { SshWorkspaceTransport } from "../src/runtime/sshWorkspaceTransport.mjs";

const runFile = promisify(execFile);

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "ssh reference with spaces-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const configPath = join(root, "config");
  const knownHostsPath = join(root, "known_hosts");
  const keyPath = join(root, "fixture-key");
  await runFile("/usr/bin/ssh-keygen", ["-t", "ed25519", "-N", "", "-f", keyPath]);
  const publicKey = (await readFile(`${keyPath}.pub`, "utf8")).trim().split(/\s+/u).slice(0, 2).join(" ");
  await writeFile(configPath, "Host fixture-one fixture-two wildcard*\n  HostName fixture.example.invalid\n  User fixture\n  Port 22\nHost fixture-one\n  ForwardAgent yes\n");
  await writeFile(knownHostsPath, `fixture.example.invalid ${publicKey}\n`);
  const records = new Map();
  const repository = {
    registerConnection(input) { records.set(input.connectionId, input); const { credentialRef, ...result } = input; return result; },
    connection(id) { return records.get(id); }
  };
  const commands = [];
  const service = new SshConnectionService({ repository, referenceDirectory: join(root, "references"), configPath, knownHostsPath,
    run: (binary, args, options) => {
      commands.push({ binary, args });
      if (args.includes("-s") && args.at(-1) === "corptie-host-v1") {
        throw Object.assign(new Error("Unix fixture"), { code: 255, stderr: "subsystem request failed on channel 0" });
      }
      return runFile(binary, args, options);
    } });
  return { root, service, records, configPath, knownHostsPath, publicKey, commands };
}

test("connection registration pins reviewed public host key and retains authentication as a private local reference", async (t) => {
  const f = await fixture(t);
  assert.deepEqual(await f.service.listAliases(), ["fixture-one", "fixture-two"]);
  const inspection = await f.service.inspectAlias("fixture-one");
  assert.equal(inspection.target.hostname, "fixture.example.invalid");
  assert.equal(inspection.keys[0].algorithm, "ssh-ed25519");
  const connection = await f.service.register({ hostAlias: "fixture-one", label: "Fixture", fingerprint: inspection.keys[0].fingerprint });
  assert.equal(connection.credentialRef, undefined);
  const resolved = await f.service.resolve(connection.connectionId);
  assert.equal(resolved.configPath, f.configPath);
  assert.equal(resolved.hostIdentity, connection.hostIdentity);
  assert.equal((await stat(resolved.knownHostsPath)).mode & 0o777, 0o600);
  assert.match(await readFile(resolved.knownHostsPath, "utf8"), /^corptie-[a-f0-9-]+ ssh-ed25519 /u);
  const ref = f.records.get(connection.connectionId).credentialRef;
  const contents = await readFile(join(f.root, "references", `${ref.split(":")[1]}.json`), "utf8");
  assert.ok(!contents.includes("PRIVATE KEY"));
  assert.ok(!contents.includes("fixture-key"));
  assert.ok(f.commands.every(({ binary, args }) => binary.endsWith("ssh-keygen") || args.includes("-G")), "all inspection commands must be local-only");
});

test("replaced aliases, host pins and reference permissions require explicit re-registration", async (t) => {
  const f = await fixture(t);
  const fingerprint = (await f.service.inspectAlias("fixture-one")).keys[0].fingerprint;
  const connection = await f.service.register({ hostAlias: "fixture-one", label: "Fixture", fingerprint });
  const original = await readFile(f.configPath, "utf8");
  await writeFile(f.configPath, original.replace("fixture.example.invalid", "other.example.invalid"));
  await assert.rejects(f.service.resolve(connection.connectionId), { code: "SSH_REFERENCE_CHANGED" });
  await writeFile(f.configPath, original);
  const resolved = await f.service.resolve(connection.connectionId);
  await writeFile(resolved.knownHostsPath, "replaced-key");
  await assert.rejects(f.service.resolve(connection.connectionId), { code: "SSH_REFERENCE_CHANGED" });
});

test("untrusted/revoked keys and malicious aliases are rejected without connecting", async (t) => {
  const f = await fixture(t);
  await assert.rejects(f.service.inspectAlias("-oProxyCommand=echo secret"), { code: "SSH_ALIAS_INVALID" });
  await assert.rejects(f.service.register({ hostAlias: "fixture-one", label: "Fixture", fingerprint: "SHA256:unreviewed" }), { code: "SSH_HOST_KEY_CHANGED" });
  await writeFile(f.knownHostsPath, `fixture.example.invalid ${f.publicKey}\n@revoked fixture.example.invalid ${f.publicKey}\n`);
  await assert.rejects(f.service.inspectAlias("fixture-one"), { code: "SSH_HOST_KEY_REVOKED" });
  await writeFile(f.knownHostsPath, "");
  await assert.rejects(f.service.inspectAlias("fixture-one"), { code: "SSH_TRUSTED_HOST_KEY_REQUIRED" });
});

test("hashed known_hosts entries are resolved by OpenSSH without network access", async (t) => {
  const f = await fixture(t);
  const fingerprint = (await f.service.inspectAlias("fixture-one")).keys[0].fingerprint;
  await runFile("/usr/bin/ssh-keygen", ["-H", "-f", f.knownHostsPath]);
  assert.ok((await readFile(f.knownHostsPath, "utf8")).startsWith("|1|"));
  assert.equal((await f.service.inspectAlias("fixture-one")).keys[0].fingerprint, fingerprint);
});

test("saved connections reject later host key revocation and trust removal before transport launch", async (t) => {
  const f = await fixture(t);
  const fingerprint = (await f.service.inspectAlias("fixture-one")).keys[0].fingerprint;
  const connection = await f.service.register({ hostAlias: "fixture-one", label: "Fixture", fingerprint });
  let launches = 0;
  const transport = new SshWorkspaceTransport({ resolveConnection: (id) => f.service.resolve(id),
    spawnProcess: () => { launches++; throw new Error("must not launch"); } });
  for (const trust of [`fixture.example.invalid ${f.publicKey}\n@revoked fixture.example.invalid ${f.publicKey}\n`, ""]) {
    await writeFile(f.knownHostsPath, trust);
    await assert.rejects(transport.execute({ connectionRef: connection.connectionId, expectedHostIdentity: connection.hostIdentity,
      cwd: "/remote", argv: ["true"] }), { code: "SSH_CONNECTION_UNAVAILABLE" });
  }
  assert.equal(launches, 0);
  await writeFile(f.knownHostsPath, `fixture.example.invalid ${f.publicKey}\n`);
  assert.equal((await f.service.resolve(connection.connectionId)).hostIdentity, connection.hostIdentity);
});

test("transport options preserve private known_hosts paths containing spaces in OpenSSH config parsing", async (t) => {
  const f = await fixture(t);
  const fingerprint = (await f.service.inspectAlias("fixture-one")).keys[0].fingerprint;
  const connection = await f.service.register({ hostAlias: "fixture-one", label: "Fixture", fingerprint });
  const resolved = await f.service.resolve(connection.connectionId);
  const transport = new SshWorkspaceTransport({ resolveConnection: (id) => f.service.resolve(id),
    // -G exits after config expansion; it never connects or runs the remote command.
    spawnProcess: (binary, args, options) => spawn(binary, ["-G", ...args], options) });
  const result = await transport.execute({ connectionRef: connection.connectionId, expectedHostIdentity: connection.hostIdentity, cwd: "/remote", argv: ["true"] });
  assert.equal(result.exitCode, 0);
  assert.ok(result.stdout.includes(`userknownhostsfile ${resolved.knownHostsPath}`));
  assert.match(result.stdout, /forwardagent no/u);
  assert.match(result.stdout, /stricthostkeychecking true|stricthostkeychecking yes/u);
});

test("pasted SSH commands preserve connection arguments without executing shell text", async (t) => {
  const f = await fixture(t);
  const command = 'ssh -C -p 2200 -i "/tmp/key with spaces" -o IdentitiesOnly=yes dev@fixture.example.invalid';
  await writeFile(f.knownHostsPath, `[fixture.example.invalid]:2200 ${f.publicKey}\n`);
  const inspected = await f.service.inspectCommand(command);
  assert.equal(inspected.target.port, "2200");
  assert.equal(inspected.target.user, "dev");
  const run = f.service.run;
  let login;
  f.service.run = (bin, args, opts) => {
    if (args.at(-1) === "true") { login = args; return {}; }
    return run(bin, args, opts);
  };
  const saved = await f.service.register({ command, label: "direct", fingerprint: inspected.keys[0].fingerprint });
  assert.ok(login.includes("/tmp/key with spaces"));
  assert.ok((await f.service.resolve(saved.connectionId)).options.includes("2200"));
  for (const bad of ["ssh -o ProxyCommand=anything host", "ssh host echo test", "ssh -p 99999 host"]) {
    await assert.rejects(f.service.inspectCommand(bad), { code: "SSH_COMMAND_INVALID" });
  }
});

test("draft login tests use the reviewed key and never save a connection", async (t) => {
  const f = await fixture(t);
  const fingerprint = (await f.service.inspectAlias("fixture-one")).keys[0].fingerprint;
  const run = f.service.run;
  let attempts = 0;
  f.service.run = (bin, args, opts) => {
    if (!args.at(-1).startsWith("curl -q ")) return run(bin, args, opts);
    if (++attempts === 2) throw new Error("authentication refused");
    return { stdout: attempts === 1 ? '{"service":"corptie-backend"}' : "" };
  };
  assert.deepEqual(await f.service.testConnection({ hostAlias: "fixture-one", fingerprint }), { connected: true, serviceDetected: true });
  await assert.rejects(f.service.testConnection({ command: "ssh fixture@fixture.example.invalid", fingerprint }), { code: "SSH_LOGIN_FAILED" });
  await assert.rejects(f.service.testConnection({ hostAlias: "fixture-one", fingerprint: "changed" }), { code: "SSH_HOST_KEY_CHANGED" });
  assert.deepEqual(await f.service.testConnection({ hostAlias: "fixture-one", fingerprint }), { connected: true, serviceDetected: false });
  assert.equal(attempts, 3);
  assert.equal(f.records.size, 0);
  assert.deepEqual(await readdir(join(f.root, "references")), []);
});

test("command options survive registration and reach the actual SSH argument vector", async (t) => {
  const f = await fixture(t);
  await writeFile(f.knownHostsPath, `[fixture.example.invalid]:2222 ${f.publicKey}\n`);
  const identity = join(f.root, "fixture-key");
  const command = `ssh -p 2222 -i "${identity}" -C -o IdentitiesOnly=yes fixture@fixture.example.invalid`;
  const inspection = await f.service.inspectCommand(command);
  assert.deepEqual(inspection.target, { hostname: "fixture.example.invalid", port: "2222", user: "fixture" });
  const run = f.service.run;
  f.service.run = (binary, args, options) => args.at(-1) === "true" ? {} : run(binary, args, options);
  const connection = await f.service.register({ command, label: "Command", fingerprint: inspection.keys[0].fingerprint });
  const transport = new SshWorkspaceTransport({
    resolveConnection: (id) => f.service.resolve(id),
    spawnProcess: (binary, args, options) => spawn(binary, ["-G", ...args], options)
  });
  const result = await transport.execute({ connectionRef: connection.connectionId, expectedHostIdentity: connection.hostIdentity, cwd: "/remote", argv: ["true"] });
  assert.equal(result.exitCode, 0);
  assert.match(result.stdout, /port 2222/);
  assert.ok(result.stdout.includes(`identityfile ${identity}`));
  assert.match(result.stdout, /identitiesonly yes/);
});

test("invalid commands and unsupported options fail explicitly", async (t) => {
  const f = await fixture(t);
  for (const command of ["ssh -p 70000 host", "ssh -J jump host", "ssh host echo hi", "ssh -o ProxyCommand=evil host", 'ssh -i "unfinished host', "sh -c evil"]) {
    await assert.rejects(f.service.inspectCommand(command), { code: "SSH_COMMAND_INVALID" });
  }
});

test("Windows probes use a fixed pinned subsystem, recheck server identity at confirmation and persist it privately", async t => {
  const f = await fixture(t);
  const hostAlias = "fixture-one";
  const fingerprint = (await f.service.inspectAlias(hostAlias)).keys[0].fingerprint;
  const input = { hostAlias, label: "Windows", verifyConnection: "yes", fingerprint };
  const run = f.service.run;
  let readOnly = true;
  let serverId = "cf6c8154-bd10-4deb-821b-4b401b72201f";
  let mode = "valid";
  f.service.run = (bin, args, opts) => {
    if (bin !== "/usr/bin/ssh" || args.includes("-G")) return run(bin, args, opts);
    assert.deepEqual(args.slice(-3), ["--", hostAlias, "corptie-host-v1"]);
    for (const arg of ["-n", "-s", "-T", "StrictHostKeyChecking=yes", "ForwardAgent=no", "ClearAllForwardings=yes"]) {
      assert.ok(args.includes(arg));
    }
    if (mode === "bad") return { stdout: "unsupported version" };
    if (mode === "denied") throw Object.assign(new Error(), { code: 255, stderr: "permission denied" });
    return { stdout: JSON.stringify({ protocol: "corptie-host-v1", serverId, platform: "win32", ok: true, readOnly,
      service: "corptie-backend", version: "1", storeReady: true, deviceGatewayReady: true, maintenance: false }) };
  };
  assert.deepEqual(await f.service.testConnection(input), { connected: true, serviceDetected: true });
  serverId = "23fa3be1-c343-411b-b6e2-ebc31f46fba7";
  await assert.rejects(f.service.register(input), { code: "SSH_HOST_IDENTITY_CHANGED" });
  assert.deepEqual(await readdir(join(f.root, "references")), []);
  mode = "bad";
  await assert.rejects(f.service.testConnection(input), { code: "SSH_HOST_PROTOCOL_INVALID" });
  mode = "denied";
  await assert.rejects(f.service.register(input), { code: "SSH_LOGIN_FAILED" });
  mode = "valid";
  await f.service.testConnection(input);
  const saved = await f.service.register(input);
  assert.equal(saved.windowsServerId, undefined);
  assert.equal((await f.service.resolve(saved.connectionId)).windowsServerId, serverId);
  const directoryId = serverId;
  readOnly = false;
  await assert.rejects(f.service.register(input), { code: "SSH_HOST_IDENTITY_CHANGED" });
  serverId = "cf6c8154-bd10-4deb-821b-4b401b72201f";
  await f.service.testConnection(input);
  const execution = await f.service.register(input);
  assert.notEqual(execution.hostIdentity, saved.hostIdentity);
  assert.equal((await f.service.resolve(execution.connectionId)).windowsServerId, serverId);
  assert.equal((await f.service.resolve(saved.connectionId)).windowsServerId, directoryId);
});

test("fresh command resolution distinguishes an offline key lookup from a changed pin without launching SSH", async t => {
  const f = await fixture(t);
  await writeFile(f.knownHostsPath, "");
  const run = f.service.run;
  let mode = "trusted";
  f.service.run = (binary, args, options) => {
    if (binary.endsWith("ssh-keyscan")) {
      if (mode === "offline") throw Object.assign(new Error("offline"), { code: 1 });
      const key = mode === "trusted" ? f.publicKey : "ssh-ed25519 " + Buffer.alloc(64, 1).toString("base64");
      return { stdout: "fixture.example.invalid " + key + "\n" };
    }
    if (args.at(-1) === "true") return {};
    return run(binary, args, options);
  };
  const command = "ssh fixture@fixture.example.invalid";
  const inspection = await f.service.inspectCommand(command);
  const saved = await f.service.register({ command, label: "direct", fingerprint: inspection.keys[0].fingerprint });
  const transport = new SshWorkspaceTransport({
    resolveConnection: (id, options) => f.service.resolve(id, options),
    spawnProcess: () => assert.fail("no remote command may run during a failed key lookup")
  });
  const request = { connectionRef: saved.connectionId, expectedHostIdentity: saved.hostIdentity,
    cwd: "/", argv: ["true"], fresh: true };
  mode = "offline";
  const result = await transport.execute(request);
  assert.equal(result.state, "not_started");
  assert.equal(result.reason, "host_unreachable");
  mode = "changed";
  await assert.rejects(transport.execute(request), { code: "SSH_CONNECTION_UNAVAILABLE" });
  mode = "trusted";
  assert.equal((await f.service.resolve(saved.connectionId, { fresh: true })).hostIdentity, saved.hostIdentity);
});
