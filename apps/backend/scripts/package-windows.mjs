import { execFileSync } from "node:child_process";
import { copyFile, mkdir, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { verifyNativeDatabaseDependencies } from "../../../scripts/check-native-database-dependencies.mjs";
import { copyBackendPayload } from "./backend-payload.mjs";

const source = fileURLToPath(new URL("../", import.meta.url));
const output = process.argv[2];
if (process.platform !== "win32" || process.arch !== "x64" || !process.versions.node.startsWith("24.")) {
  throw new Error("Build on Windows x64 using Node.js 24.");
}
if (!output || !isAbsolute(output)) throw new Error("Specify a new absolute package directory outside the repository.");
const dest = resolve(output);
const parent = relative(await realpath(join(source, "../..")), await realpath(dirname(dest)));
if (!isAbsolute(parent) && parent !== ".." && !parent.startsWith(".." + sep)) {
  throw new Error("Choose a destination outside the checkout.");
}
await verifyNativeDatabaseDependencies(join(source, "native"));
await mkdir(dest);
await copyBackendPayload(source, dest);
await copyFile(process.execPath, join(dest, "node.exe"));
execFileSync(join(dest, "node.exe"), ["scripts/check-windows-host.mjs"], { cwd: dest, stdio: "inherit" });
console.log("Prepared Windows x64 host at", dest);
