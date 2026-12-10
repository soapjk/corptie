// Run as the Corptie service owner on a headless target.
import { access } from "node:fs/promises";
import { homedir } from "node:os";
import { resolve, join } from "node:path";
import { issueHostReadInvite } from "./application/hostReadRelay.mjs";

if (process.argv.length > 3 || process.argv[2]?.startsWith("-")) {
  console.log("用法：node host-read-invite.mjs [Corptie 数据目录]");
  process.exit(process.argv[2] === "--help" ? 0 : 1);
}
const directory = resolve(process.argv[2] || process.env.CORPTIE_DATA_ROOT || join(homedir(), ".corptie"));
try {
  await access(join(directory, "client-devices", "devices.json"));
} catch {
  console.error("找不到已初始化的 Corptie 后端。请指定该服务正在使用的数据目录。");
  process.exit(1);
}
const invite = await issueHostReadInvite(join(directory, "client-devices"));
console.log("只读转接授权码（5 分钟内有效，可兑换一次）");
console.log(invite.code);
