#!/usr/bin/env node
import { readFile, readdir, stat } from "node:fs/promises";
import { createHash } from "node:crypto";
import { dirname, extname, isAbsolute, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

import { verifyNativeDatabaseDependencies } from "./check-native-database-dependencies.mjs";

const DRIVER_MODULES = new Set(["node:sqlite", "sqlite", "sqlite3", "better-sqlite3", "sql.js"]);
const SOURCE_EXTENSIONS = new Set([".mjs", ".js", ".cjs"]);
const scriptPath = fileURLToPath(import.meta.url);

// This is a conservative local-module dependency audit, not a runtime loader.
// It never executes an inspected module. Computed loading/Worker targets are
// unresolved findings; neither filenames nor comments grant thread ownership.
export async function auditDatabaseBoundary({ root, manifest }) {
  root = resolve(root);
  if (manifest?.version !== 1 || !Array.isArray(manifest.sourceRoots)
    || !Array.isArray(manifest.mainEntrypoints) || !Array.isArray(manifest.workerEntrypoints)) {
    throw new Error("Invalid database boundary manifest");
  }
  const issues = [];
  const modules = new Map();
  const pathWithinRoot = path => {
    const absolute = resolve(root, path);
    if (relative(root, absolute).startsWith(`..${sep}`) || relative(root, absolute) === "..") throw new Error("Manifest path escapes repository root");
    return absolute;
  };
  const excluded = (manifest.excludedRoots ?? []).map(pathWithinRoot);
  const display = path => relative(root, path).split(sep).join("/");
  const isExcluded = path => excluded.some(base => path === base || path.startsWith(`${base}${sep}`));
  async function collect(directory) {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const path = resolve(directory, entry.name);
      if (isExcluded(path) || ["node_modules", ".git"].includes(entry.name)) continue;
      if (entry.isSymbolicLink()) {
        issues.push({ code: "UNREVIEWED_SOURCE_SYMLINK", file: display(path), line: 1 });
      } else if (entry.isDirectory()) await collect(path);
      else if (SOURCE_EXTENSIONS.has(extname(path))) modules.set(path, null);
    }
  }
  for (const path of manifest.sourceRoots) await collect(pathWithinRoot(path));
  let nativeReview;
  async function localTarget(importer, specifier) {
    if (!specifier.startsWith(".") && !isAbsolute(specifier) && !specifier.startsWith("file:")) return null;
    const target = specifier.startsWith("file:") ? fileURLToPath(specifier) : resolve(dirname(importer), specifier);
    if (relative(root, target).startsWith(`..${sep}`)) {
      issues.push({ code: "UNREVIEWED_EXTERNAL_LOCAL_IMPORT", file: display(importer), target: specifier });
      return null;
    }
    if (extname(target) === ".json") return null;
    if (display(target) === "apps/backend/native/corptie_native.node") {
      nativeReview ??= verifyNativeDatabaseDependencies(dirname(target), {requireBinary:false})
        .catch(error => issues.push({code:"NATIVE_DEPENDENCY_REVIEW_FAILED",file:display(target),target:error.message}));
      await nativeReview;
      return null;
    }
    for (const candidate of [target, `${target}.mjs`, `${target}.js`, resolve(target, "index.mjs"), resolve(target, "index.js")]) {
      if (SOURCE_EXTENSIONS.has(extname(candidate)) && await stat(candidate).then(value => value.isFile(), () => false)) {
        if (!modules.has(candidate)) modules.set(candidate, null);
        return candidate;
      }
    }
    issues.push({ code: "UNRESOLVED_LOCAL_IMPORT", file: display(importer), target: specifier });
    return null;
  }
  // Map iteration also visits newly discovered relative dependencies.
  const businessRoots = (manifest.businessRoots ?? []).map(pathWithinRoot);
  const dataAccessPaths = (manifest.dataAccessPaths ?? []).map(pathWithinRoot);
  for (const [path] of modules) {
    const source = await readFile(path, "utf8");
    const scan = scanDependencies(source);
    if (businessRoots.some(directory => path.startsWith(directory + sep)) &&
        !dataAccessPaths.some(base => path === base || path.startsWith(base + sep))) {
      for (const line of businessDatabaseAccess(source)) {
        issues.push({ code: "BUSINESS_DATABASE_ACCESS", file: display(path), line });
      }
    }
    const edges = [];
    for (const item of scan.imports) {
      const target = await localTarget(path, item.specifier);
      if (target) edges.push({ ...item, target });
    }
    const workerURLs = [];
    for (const item of scan.urls) {
      // URL literals are launch references, NOT synchronous import edges.
      if (item.specifier.startsWith(".")) workerURLs.push({ ...item, target: resolve(dirname(path), item.specifier) });
    }
    modules.set(path, { ...scan, edges, workerURLs });
  }

  const declaredWorkers = new Set(manifest.workerEntrypoints.map(entry => pathWithinRoot(entry.path)));
  for (const entry of manifest.workerEntrypoints) {
    const target = pathWithinRoot(entry.path);
    const body = modules.get(target);
    const launchers = (entry.launchers ?? []).map(pathWithinRoot);
    const valid = body && body.imports.some(item => item.specifier === "node:worker_threads")
      && launchers.some(launcher => modules.get(launcher)?.workerURLs.some(item => item.target === target)
        && reachesBuiltin(launcher, "node:worker_threads", modules));
    if (!valid) issues.push({ code: "UNVERIFIED_WORKER_ENTRY", file: display(target), line: 1 });
  }

  const imported = new Set([...modules.values()].flatMap(module => module.edges.map(edge => edge.target)));
  const mainRoots = new Set(manifest.mainEntrypoints.map(pathWithinRoot));
  // Unreferenced application modules are not silently trusted as Workers.
  for (const path of modules.keys()) if (!imported.has(path) && !declaredWorkers.has(path)) mainRoots.add(path);
  const mainPaths = reachability(mainRoots, modules);
  const reviewedProcessLoads = new Set();
  for (const review of manifest.isolatedExternalLoaders ?? []) {
    const entry = pathWithinRoot(review.entry), loader = pathWithinRoot(review.loader);
    const launcher = pathWithinRoot(review.launcher);
    const sources = new Set([...mainRoots].filter(path => path !== entry));
    const launchedSeparately = modules.get(launcher)?.workerURLs.some(url => url.target === entry)
      && reachesBuiltin(launcher, "node:child_process", modules);
    const entryIsMain = manifest.mainEntrypoints.some(path => pathWithinRoot(path) === entry);
    if (!entryIsMain && launchedSeparately && reachability([entry], modules).has(loader)
      && !reachability(sources, modules).has(loader)
      && createHash("sha256").update(await readFile(loader)).digest("hex") === review.sha256) {
      reviewedProcessLoads.add(loader);
    } else {
      issues.push({code:"ISOLATED_LOADER_REVIEW_FAILED",file:display(loader),line:1});
    }
  }
  const workerPaths = reachability(declaredWorkers, modules);
  const sensitive = new Set((manifest.databaseModules ?? []).map(pathWithinRoot));

  for (const [path, module] of modules) {
    const chain = mainPaths.get(path);
    for (const item of module.imports) {
      const local = module.edges.find(edge => edge.specifier === item.specifier)?.target;
      if (!DRIVER_MODULES.has(item.specifier) && !sensitive.has(local)) continue;
      if (chain) issues.push({ code: "MAIN_THREAD_DATABASE_DEPENDENCY", file: display(path), line: item.line,
        target: local ? display(local) : item.specifier, chain: chain.map(display) });
      else if (!workerPaths.has(path)) issues.push({ code: "UNCLASSIFIED_DATABASE_DEPENDENCY", file: display(path),
        line: item.line, target: local ? display(local) : item.specifier });
    }
    for (const issue of module.unresolved) {
      if (issue.code === "COMPUTED_MODULE_LOAD_REQUIRES_REVIEW" && reviewedProcessLoads.has(path)) continue;
      issues.push({ ...issue, file: display(path), ...(chain ? { chain: chain.map(display) } : {}) });
    }
    for (const item of module.workers) {
      const target = item.specifier?.startsWith(".") ? resolve(dirname(path), item.specifier) : null;
      if (target && !declaredWorkers.has(target)) issues.push({ code: "UNDECLARED_WORKER_ENTRY", file: display(path), line: item.line, target: display(target) });
    }
  }
  issues.sort((a, b) => a.file.localeCompare(b.file) || (a.line ?? 0) - (b.line ?? 0) || a.code.localeCompare(b.code));
  return { version: 1, passed: issues.length === 0, modules: modules.size, issues };
}

// Business modules may compose named repository operations and transactions.
export function businessDatabaseAccess(source) {
  const { tokens } = tokenize(source);
  const lines = new Set();
  for (const [index, token] of tokens.entries()) {
    if (token.kind === "id" && ["selectOne", "selectAll", "getRowsModified"].includes(token.value)) lines.add(token.line);
    if (token.value === "db" && tokens[index - 1]?.value === "." && tokens[index - 2]?.value === "store") lines.add(token.line);
    if (["string", "template", "template-literal"].includes(token.kind) &&
        /(?:^|[;\n])\s*(?:SELECT\b[\s\S]*?\bFROM\s+\w|INSERT (?:OR \w+ )?INTO |UPDATE \w+ SET |DELETE FROM |CREATE (?:VIRTUAL )?TABLE |PRAGMA )/.test(token.value)) lines.add(token.line);
  }
  return lines;
}

function reachability(roots, modules) {
  const paths = new Map();
  const queue = [...roots].map(path => [path, [path]]);
  for (let index = 0; index < queue.length; index++) {
    const [path, chain] = queue[index];
    if (paths.has(path)) continue;
    paths.set(path, chain);
    for (const edge of modules.get(path)?.edges ?? []) queue.push([edge.target, [...chain, edge.target]]);
  }
  return paths;
}
function reachesBuiltin(root, specifier, modules) {
  return [...reachability([root], modules).keys()].some(path => modules.get(path)?.imports.some(item => item.specifier === specifier));
}

export function scanDependencies(source) {
  const { tokens, unresolved } = tokenize(source);
  const imports = [], urls = [], workers = [];
  const requireNames = new Set(["require", "getBuiltinModule"]);
  const workerNames = new Set(["Worker"]);
  for (let index = 0; index < tokens.length; index++) {
    if (tokens[index].value === "Worker" && tokens[index + 1]?.value === "as") workerNames.add(tokens[index + 2]?.value);
    if (tokens[index].value === "createRequire" && tokens[index - 1]?.value === "=" && tokens[index - 2]?.kind === "id") requireNames.add(tokens[index - 2].value);
  }
  const literal = token => token && ["string", "template-literal"].includes(token.kind);
  const firstArgument = index => {
    let depth = 0;
    const result = [];
    for (let cursor = index + 1; cursor < tokens.length; cursor++) {
      const token = tokens[cursor];
      if (depth === 0 && [",", ")"].includes(token.value)) return result;
      if (["(", "[", "{"].includes(token.value)) depth++;
      if ([")", "]", "}"].includes(token.value)) depth--;
      result.push(token);
    }
    return result;
  };
  const urlSpecifier = args => args[0]?.value === "new" && args[1]?.value === "URL" && args[2]?.value === "("
    && literal(args[3]) && args.slice(4).map(token => token.value).join("") === ",import.meta.url)" ? args[3].value : null;
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index], next = tokens[index + 1];
    if (token.kind !== "id") continue;
    // A property named import is an ordinary method, including optional chaining.
    if (token.value === "import" && (next?.value === "." || tokens[index - 1]?.value === ".")) continue;
    if ((token.value === "import" || requireNames.has(token.value)) && next?.value === "(") {
      const args = firstArgument(index + 1);
      if (args.length === 1 && literal(args[0])) imports.push({ specifier: token.value === "getBuiltinModule" && args[0].value === "sqlite" ? "node:sqlite" : args[0].value, line: token.line });
      else unresolved.push({ code: "COMPUTED_MODULE_LOAD_REQUIRES_REVIEW", line: token.line });
      continue;
    }
    if (token.value === "import" || (token.value === "export" && ["*", "{"].includes(next?.value))) {
      if (token.value === "import" && literal(next)) imports.push({ specifier: next.value, line: token.line });
      else {
        for (let cursor = index + 1; cursor < tokens.length; cursor++) {
          const current = tokens[cursor];
          if (current.value === ";" || (cursor > index + 1 && ["import", "export"].includes(current.value))) break;
          if (current.value === "from" && literal(tokens[cursor + 1])) {
            imports.push({ specifier: tokens[cursor + 1].value, line: token.line });
            break;
          }
        }
      }
    }
    if (token.value === "new" && next?.value === "URL" && tokens[index + 2]?.value === "(") {
      const args = firstArgument(index + 2);
      if (args.length === 1 && literal(args[0])) urls.push({ specifier: args[0].value, line: token.line });
    }
    if (token.value === "new" && workerNames.has(next?.value) && tokens[index + 2]?.value === "(") {
      const args = firstArgument(index + 2);
      const specifier = urlSpecifier(args);
      if (specifier) workers.push({ specifier, line: token.line });
      else unresolved.push({ code: "COMPUTED_WORKER_TARGET_REQUIRES_REVIEW", line: token.line });
    }
    if ((token.value === "eval" || token.value === "Function") && next?.value === "(") {
      unresolved.push({ code: "DYNAMIC_CODE_REQUIRES_REVIEW", line: token.line });
    }
  }
  return { imports, urls, workers, unresolved };
}

// A small lexical scanner avoids matching imports in comments and SQL/text
// strings. Constructs it cannot safely inspect are reported, never whitelisted.
function tokenize(source) {
  const tokens = [], unresolved = [];
  let index = 0, line = 1;
  const regexPrefix = new Set(["(", "[", "{", "=", ":", ",", ";", "!", "?", "return", "case", "=>", "&&", "||", "??"]);
  const advance = () => { const char = source[index++]; if (char === "\n") line++; return char; };
  while (index < source.length) {
    const char = source[index], startLine = line;
    if (/\s/.test(char)) { advance(); continue; }
    if (source.startsWith("//", index) || (index === 0 && source.startsWith("#!"))) {
      while (index < source.length && advance() !== "\n") {} continue;
    }
    if (source.startsWith("/*", index)) {
      index += 2; while (index < source.length && !source.startsWith("*/", index)) advance(); index += 2; continue;
    }
    if (char === "'" || char === '"' || char === "`") {
      const quote = advance(); let value = "", interpolated = false;
      while (index < source.length && source[index] !== quote) {
        if (quote === "`" && source.startsWith("${", index)) interpolated = true;
        const current = advance();
        if (current !== "\\") { value += current; continue; }
        const escaped = advance();
        if (escaped === "u" || escaped === "x") {
          const width = escaped === "x" ? 2 : 4;
          const hex = source.slice(index, index + width);
          if (new RegExp(`^[0-9a-fA-F]{${width}}$`).test(hex)) { value += String.fromCharCode(parseInt(hex, 16)); index += width; }
          else { unresolved.push({ code: "UNSUPPORTED_STRING_ESCAPE_REQUIRES_REVIEW", line: startLine }); value += escaped; }
        } else value += ({ n: "\n", r: "\r", t: "\t", "\n": "" })[escaped] ?? escaped;
      }
      advance();
      if (interpolated && /\b(?:import|require|getBuiltinModule)\s*\(/.test(value)) unresolved.push({ code: "TEMPLATE_MODULE_LOAD_REQUIRES_REVIEW", line: startLine });
      tokens.push({ kind: quote === "`" ? (interpolated ? "template" : "template-literal") : "string", value, line: startLine });
      continue;
    }
    if (char === "/" && (!tokens.length || regexPrefix.has(tokens.at(-1).value))) {
      advance(); let bracket = false;
      while (index < source.length) {
        const current = advance();
        if (current === "\\") { advance(); continue; }
        if (current === "[") bracket = true;
        if (current === "]") bracket = false;
        if (current === "/" && !bracket) break;
      }
      while (/[a-z]/i.test(source[index] ?? "") && index < source.length) advance();
      tokens.push({ kind: "regex", value: "<regex>", line: startLine }); continue;
    }
    if (/[A-Za-z_$]/.test(char)) {
      let value = advance();
      while (index < source.length && /[A-Za-z0-9_$]/.test(source[index])) value += advance();
      tokens.push({ kind: "id", value, line: startLine }); continue;
    }
    const operator = ["=>", "&&", "||", "??"].find(value => source.startsWith(value, index));
    if (operator) { index += operator.length; tokens.push({ kind: "punctuation", value: operator, line: startLine }); }
    else tokens.push({ kind: "punctuation", value: advance(), line: startLine });
  }
  return { tokens, unresolved };
}

async function main(args) {
  const reportOnly = args.includes("--report");
  const json = args.includes("--json");
  const rootIndex = args.indexOf("--root"), manifestIndex = args.indexOf("--manifest");
  const root = rootIndex >= 0 ? resolve(args[rootIndex + 1]) : resolve(dirname(scriptPath), "..");
  const manifestPath = manifestIndex >= 0 ? resolve(args[manifestIndex + 1]) : resolve(root, "scripts/database-boundary-manifest.json");
  const result = await auditDatabaseBoundary({ root, manifest: JSON.parse(await readFile(manifestPath, "utf8")) });
  if (json) console.log(JSON.stringify(result, null, 2));
  else {
    console.log(`Database boundary: ${result.passed ? "PASS" : "INCOMPLETE"}; ${result.issues.length} unresolved entry/dependency findings.`);
    for (const issue of result.issues) console.log(`${issue.code} ${issue.file}:${issue.line ?? 1}${issue.target ? ` -> ${issue.target}` : ""}${issue.chain ? ` [${issue.chain.join(" -> ")}]` : ""}`);
    if (!result.passed && !reportOnly) console.error("Production build refused: database ownership migration is incomplete. --report only inspects; it does not authorize a build.");
  }
  if (!result.passed && !reportOnly) process.exitCode = 1;
}

if (process.argv[1] && resolve(process.argv[1]) === scriptPath) {
  main(process.argv.slice(2)).catch(error => { console.error(`Database boundary audit failed: ${error.message}`); process.exitCode = 1; });
}
