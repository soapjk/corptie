// Run as the local backend service owner.
import http from "node:http";
import { lstat } from "node:fs/promises";
import { dirname } from "node:path";

const [action, gatewayId, deviceId] = process.argv.slice(2);
const list = action === "list" && process.argv.length === 3;
const uuid = /^[a-f0-9-]{36}$/i;
if (!list && !(action === "revoke" && uuid.test(gatewayId) && uuid.test(deviceId) && process.argv.length === 5)) {
  console.error("用法：node host-workspace-grants.mjs list | revoke <gatewayId> <deviceId>");
  process.exit(1);
}
const info = await fetch("http://127.0.0.1:47321/client/v1/host-grants/owner-endpoint", { redirect: "error" });
if (!info.ok) throw new Error("无法连接本机后端");
const { socketPath } = await info.json();
if (!/^\/tmp\/corptie-enroll-[a-zA-Z0-9]+\/owner\.sock$/.test(socketPath)) throw new Error("本机服务地址无效");
const directory = await lstat(dirname(socketPath));
if (!directory.isDirectory() || directory.uid !== process.getuid() || (directory.mode & 0o077)
    || !(await lstat(socketPath)).isSocket()) throw new Error("请使用运行 Corptie 后端的系统账号");
const result = await new Promise((resolve, reject) => {
  const request = http.request({ socketPath, path: list ? "/grants" : "/revoke", method: list ? "GET" : "POST" }, response => {
    const chunks = [];
    response.on("data", chunk => chunks.push(chunk));
    response.on("error", reject);
    response.on("end", () => response.statusCode === 200 ? resolve(Buffer.concat(chunks).toString()) : reject(new Error("操作失败")));
  });
  request.on("error", reject);
  request.end(list ? undefined : JSON.stringify({ gatewayId, deviceId }));
});
console.log(JSON.stringify(JSON.parse(result), null, 2));
