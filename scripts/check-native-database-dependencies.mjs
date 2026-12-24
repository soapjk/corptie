import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { lstat, readFile, readdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execute = promisify(execFile);
const reviewedInputs = "0f2135b69ebbc34d37bcffd510ee836cae13a14213bb7cc176353ba9cd204d9f";
const linkedLibraries = new Set([
  "/System/Library/Frameworks/Security.framework/Versions/A/Security",
  "/System/Library/Frameworks/CoreFoundation.framework/Versions/A/CoreFoundation",
  "/usr/lib/libSystem.B.dylib"
]);

// This addon implements the directory, source journal and Keychain APIs.
// Changes to the Rust/C sources, build script, dependency lock or Cargo source
// configuration require a new review, even if the linker output is unchanged.
export async function verifyNativeDatabaseDependencies(directory, { requireBinary = true } = {}) {
  const paths = ["Cargo.toml", "Cargo.lock", "build.rs"];
  for (const tree of ["src", ".cargo"]) {
    const visit = async dir => {
      if (!(await lstat(join(directory, dir))).isDirectory()) throw new Error("Invalid native source directory");
      for (const entry of await readdir(join(directory, dir), { withFileTypes:true })) {
        const path = dir + "/" + entry.name;
        if (entry.isDirectory()) await visit(path);
        else paths.push(path);
      }
    };
    await visit(tree);
  }
  const hash = createHash("sha256");
  for (const path of paths.sort()) {
    const file = join(directory, path);
    if (!(await lstat(file)).isFile()) throw new Error("Invalid native source input: " + path);
    hash.update(path + "\0").update(createHash("sha256").update(await readFile(file)).digest());
  }
  if (hash.digest("hex") !== reviewedInputs) throw new Error("Native build inputs have changed since database dependency review");

  const file = join(directory, "corptie_native.node");
  const info = await lstat(file).catch(error => {
    if (error.code === "ENOENT" && !requireBinary) return null;
    throw error;
  });
  if (!info) return;
  if (!info.isFile()) throw new Error("Invalid native binary");
  if (process.platform === "win32") {
    const { stdout: imports } = await execute("dumpbin.exe", ["/nologo", "/imports", file], { maxBuffer: 16777216 });
    const libraries = [...imports.matchAll(/^\s+([\w.-]+\.(?:dll|exe))\s*$/gim)].map(match => match[1]);
    const allowed = /^(?:node\.exe|(?:kernel32|ntdll|userenv|advapi32|bcrypt(?:primitives)?|ws2_32|vcruntime140(?:_1)?|ucrtbase|api-ms-win-(?:core|crt)-[a-z0-9-]+)\.dll)$/i;
    if (!libraries.length || libraries.some(name => !allowed.test(name)) || /sqlite3?_|\bnapi_run_script\b/iu.test(imports)) {
      throw new Error("Native binary contains unreviewed Windows imports: " + libraries.join(", "));
    }
    return;
  }
  if (process.platform === "linux") {
    const { stdout: dynamic } = await execute("readelf", ["-dW", file]);
    const needed = [...dynamic.matchAll(/\(NEEDED\).*?\[([^\]]+)\]/gu)].map(match => match[1]);
    const allowed = new Set(["libgcc_s.so.1", "libc.so.6", "libm.so.6", "libpthread.so.0",
      "ld-linux-x86-64.so.2", "ld-linux-aarch64.so.1"]);
    if (!needed.length || needed.some(name => !allowed.has(name)) || /\((?:RUNPATH|RPATH)\)/u.test(dynamic)) {
      throw new Error("Native binary links unreviewed Linux libraries");
    }
    const { stdout: symbols } = await execute("nm", ["-D", file], { maxBuffer: 16777216 });
    if (/sqlite3?_|\b(?:dlopen|dlsym|napi_run_script)\b/iu.test(symbols)) throw new Error("Invalid native imports");
    return;
  }
  const [{ stdout: headers }, { stdout: symbols }] = await Promise.all([
    execute("/usr/bin/otool", ["-arch", "all", "-l", file], {maxBuffer:4*1024*1024}),
    execute("/usr/bin/nm", ["-arch", "all", file], {maxBuffer:16*1024*1024})
  ]);
  const dependencies = [...headers.matchAll(/^\s*cmd LC_(?:LOAD(?:_WEAK|_UPWARD)?|REEXPORT|LAZY_LOAD)_DYLIB\s+cmdsize \d+\s+name (.+?) \(offset \d+\)/gm)].map(match => match[1]);
  if (dependencies.length === 0 || dependencies.some(name => !linkedLibraries.has(name)))
    throw new Error("Native binary links unreviewed libraries: " + dependencies.join(", "));
  if (/sqlite3?_|\b_(?:dlopen|dlsym|napi_run_script)\b/i.test(symbols))
    throw new Error("Native binary contains database or unreviewed runtime loader symbols");
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await verifyNativeDatabaseDependencies(resolve(process.argv[2]));
}
