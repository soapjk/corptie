// Started only by the opt-in macOS SSHWorkspaceTests. No user config, agent,
// saved credentials or production backend is used.
import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { SshConnectionService } from "../../src/application/sshConnectionService.mjs";
import { handleSshWorkspaceHttpRequest } from "../../src/application/sshWorkspaceHttpApi.mjs";
import { SshWorkspaceTransport } from "../../src/runtime/sshWorkspaceTransport.mjs";

if (process.env.CORPTIE_RUN_SSH_LOOPBACK !== "1") throw new Error("The isolated SSH fixture requires explicit opt-in");

const run = promisify(execFile);
const loopback = "127.0.0.1";
const token = randomUUID();
const directory = await mkdtemp(join(tmpdir(), "corptie-ssh-loopback-"));
const configPath = join(directory, "config");
const knownHostsPath = join(directory, "known_hosts");
const identity = join(directory, "client key");
const hostKey = join(directory, "host");
const server = createServer();
const reservation = createServer();
let sshd;
let stopping;

async function listen(listener) {
  listener.listen(0, loopback);
  await once(listener, "listening");
  return listener.address().port;
}

async function stopSSH() {
  if (!sshd || sshd.exitCode !== null || sshd.signalCode !== null) return;
  if (!stopping) {
    stopping = once(sshd, "exit");
    sshd.kill();
  }
  await stopping;
}

try {
  const servicePort = process.env.CORPTIE_SSH_TEST_SERVICE_PORT;
  if (servicePort !== undefined && (!/^\d+$/.test(servicePort) || +servicePort < 1024 ||
      +servicePort > 65535 || +servicePort === 47321)) throw new Error("Expected an isolated service port");
  for (const path of [identity, hostKey]) {
    await run("/usr/bin/ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", path]);
  }
  const port = await listen(reservation);
  const user = userInfo().username;
  const alias = "corptie-loopback";
  const command = `ssh -i "${identity}" -p ${port} -o IdentitiesOnly=yes ${user}@${loopback}`;
  await writeFile(configPath, `Host ${alias}
  HostName ${loopback}
  User ${user}
  Port ${port}
  IdentityFile "${identity}"
  IdentitiesOnly yes
  IdentityAgent none
`);
  await writeFile(knownHostsPath, `[${loopback}]:${port} ${await readFile(hostKey + ".pub", "utf8")}`);
  const daemonConfig = join(directory, "sshd_config");
  await writeFile(daemonConfig, `ListenAddress ${loopback}
Port ${port}
HostKey "${hostKey}"
PidFile "${directory}/sshd.pid"
AuthorizedKeysFile "${identity}.pub"
AllowUsers ${user}
AuthenticationMethods publickey
UsePAM no
PasswordAuthentication no
KbdInteractiveAuthentication no
PermitUserRC no
PermitTTY no
DisableForwarding yes
`);
  await new Promise(resolve => reservation.close(resolve));
  sshd = spawn("/usr/sbin/sshd", ["-D", "-e", "-f", daemonConfig], { stdio: ["ignore", "ignore", "pipe"] });
  await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error("Loopback sshd did not start")), 5000);
    sshd.once("error", reject);
    sshd.once("exit", () => { clearTimeout(timeout); reject(new Error("Loopback sshd exited before listening")); });
    sshd.stderr.on("data", data => {
      if (data.toString().includes("Server listening on")) { clearTimeout(timeout); resolve(); }
    });
  });

  const records = new Map();
  const repository = {
    connection: id => records.get(id),
    listConnections: () => [...records.values()].map(publicFields),
    registerConnection(record) {
      records.set(record.connectionId, record);
      return publicFields(record);
    }
  };
  function publicFields({ connectionId, hostIdentity, hostAlias, label }) {
    return { connectionId, hostIdentity, hostAlias, label };
  }

  const apiPort = await listen(server);
  const base = `http://${loopback}:${apiPort}`;
  if (apiPort === 47321 || apiPort === Number(servicePort)) throw new Error("Test API port collision");
  server.on("request", async (request, response) => {
    const url = new URL(request.url, base);
    if (url.pathname === "/health") {
      response.end(JSON.stringify({ service: "corptie-backend", ok: true, storeReady: true, version: "fixture" }));
      return;
    }
    const [, secret, mode, ...route] = url.pathname.split("/");
    if (secret !== token || !["ready", "absent", "offline"].includes(mode)) {
      response.writeHead(404).end();
      return;
    }
    if (mode === "offline") await stopSSH();
    url.pathname = "/" + route.join("/");
    // Only redirect the health destination, before running real ssh and curl.
    // A loopback sshd shares the Mac's network namespace, including port 47321.
    const health = mode === "absent" ? base + "/absent" : `http://${loopback}:${servicePort ?? apiPort}/health`;
    function isolatedArgs(args) {
      const target = args.at(-2);
      if (target !== alias && target !== loopback) throw new Error("Unexpected SSH host");
      if (target === loopback && args[args.indexOf("-p") + 1] !== String(port)) throw new Error("Unexpected SSH port");
      const remote = args.at(-1);
      if (remote === "corptie-host-v1" && args.includes("-s") && args.includes("-n")) return args;
      if (remote !== "true" && !remote.includes("http://127.0.0.1:47321/health")) throw new Error("Unexpected SSH command");
      return [...args.slice(0, -1), remote.replace("http://127.0.0.1:47321/health", health)];
    }
    const connections = new SshConnectionService({
      repository, configPath, knownHostsPath, referenceDirectory: join(directory, "references"),
      run(binary, args, options) {
        if (binary === "/usr/bin/ssh-keyscan") throw new Error("Only pre-pinned fixtures are allowed");
        return run(binary, binary === "/usr/bin/ssh" && args[0] !== "-G" ? isolatedArgs(args) : args, options);
      }
    });
    const transport = new SshWorkspaceTransport({
      resolveConnection: id => connections.resolve(id),
      spawnProcess: (binary, args, options) => spawn(binary, isolatedArgs(args), options)
    });
    if (!await handleSshWorkspaceHttpRequest({ request, response, url, connections, repository, transport })) {
      response.writeHead(404).end();
    }
  });
  process.stdout.write(JSON.stringify({ base: base + "/" + token, command, alias }) + "\n");
  await new Promise(resolve => {
    process.once("SIGTERM", resolve);
    process.stdin.once("end", resolve);
    process.stdin.resume();
    setTimeout(resolve, 90000).unref();
  });
} finally {
  process.stdin.pause();
  if (reservation.listening) reservation.close();
  server.close();
  server.closeAllConnections();
  await stopSSH();
  await rm(directory, { recursive: true, force: true });
}
