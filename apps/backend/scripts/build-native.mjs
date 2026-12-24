import { execFileSync } from "node:child_process";
import { copyFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { verifyNativeDatabaseDependencies } from "../../../scripts/check-native-database-dependencies.mjs";

const cwd = fileURLToPath(new URL("../native/", import.meta.url));
const output = join(cwd, "corptie_native.node");
const binary = { darwin: "libcorptie_native.dylib", linux: "libcorptie_native.so", win32: "corptie_native.dll" }[process.platform];
if (!binary) throw new Error("Unsupported native target");
execFileSync("cargo", ["build", "--release", "--locked"], { cwd, stdio: "inherit" });
copyFileSync(join(cwd, "target", "release", binary), output);
if (process.platform === "darwin") execFileSync("codesign", ["--force", "--sign", "-", output], { stdio: "inherit" });
await verifyNativeDatabaseDependencies(cwd);
createRequire(import.meta.url)(output);
