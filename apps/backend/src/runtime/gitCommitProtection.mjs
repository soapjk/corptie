import { execFile } from "node:child_process";
import { lstat, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

import { repositoryPrivateRoot, migrateRepositoryGitState, readRepositoryPrivateState, publishRepositoryPrivateState, WARNING_STATE_PATH } from "./repositoryPrivateState.mjs";

const execFileAsync = promisify(execFile);
const MANAGED_HEADER = "# Corptie local Agent configuration";

export class GitCommitProtection {
  constructor(options = {}) {
    this.execFile = options.execFile ?? execFileAsync;
    this.configPath = options.configPath;
    this.rules = options.rules ?? null;
  }

  async inspect(workingDirectory) {
    const root = (await this.gitOutput(workingDirectory, ["rev-parse", "--show-toplevel"])).trim();
    const statusRaw = await this.gitOutput(root, [
      "status", "--porcelain=v1", "-z", "--untracked-files=all"
    ]);
    const changedPaths = parseStatusPaths(statusRaw);
    const rules = await this.loadRules();
    const protectedPaths = [];
    const matchedRules = [];
    const localSymlinkPaths = [];
    for (const rule of rules) {
      const matches = changedPaths.filter((path) => pathMatchesRule(path, rule));
      if (matches.length === 0) continue;
      const rulePathIsSymlink = await isSymbolicLink(join(root, rule.path));
      if (rule.onlyWhenSymlink === true && !rulePathIsSymlink) continue;
      matchedRules.push(rule);
      protectedPaths.push(...matches);
      if (rulePathIsSymlink) localSymlinkPaths.push(rule.path);
    }
    const uniquePaths = [...new Set(protectedPaths)].sort();
    const directory = matchedRules.length === 1 && matchedRules[0].kind === "directory"
      ? commonProtectedDirectory(uniquePaths, matchedRules[0].path, statusRaw) : null;
    const warningEnabled = await this.warningEnabled(root);
    return {
      repositoryRoot: root,
      protectedPaths: uniquePaths,
      ...(directory ? { ignoreDirectory: directory } : {}),
      localSymlinkPaths: [...new Set(localSymlinkPaths)].sort(),
      suggestedIgnorePatterns: matchedRules.map(ignorePatternForRule),
      warningEnabled,
      requiresDecision: warningEnabled && protectedPaths.length > 0
    };
  }

  async resolve(workingDirectory, input = {}) {
    const inspection = await this.inspect(workingDirectory);
    const decision = String(input.decision ?? "");
    const scoped = decision === "ignore_listed" || decision.startsWith("ignore_directory:");
    const directory = inspection.ignoreDirectory;
    if (scoped && (!directory || (decision !== "ignore_listed" && decision !== "ignore_directory:" + directory))) {
      throw Object.assign(new Error("The protected paths changed. Review them again."), {code:"GIT_COMMIT_PROTECTION_REQUIRED", protection:inspection});
    }
    const ignoring = decision === "ignore" || scoped;
    if (inspection.localSymlinkPaths.length > 0 && !ignoring) {
      const error = new Error(
        `Local Agent configuration links cannot be committed: ${inspection.localSymlinkPaths.join(", ")}. Replace the links with real project files before committing them.`
      );
      error.code = "GIT_LOCAL_AGENT_SYMLINK_NOT_COMMITTABLE";
      error.protection = inspection;
      throw error;
    }
    if (inspection.requiresDecision && !ignoring && decision !== "include") {
      const error = new Error("Choose whether to add local Agent files to .gitignore or include them in this commit.");
      error.code = "GIT_COMMIT_PROTECTION_REQUIRED";
      error.protection = inspection;
      throw error;
    }
    if (ignoring && inspection.protectedPaths.length > 0) {
      let patterns = inspection.suggestedIgnorePatterns;
      if (scoped) {
        patterns = decision === "ignore_listed" ? inspection.protectedPaths.map(literalPattern) : [literalPattern(directory) + "/"];
      }
      await appendGitignore(inspection.repositoryRoot, patterns);
      if (scoped && (await this.inspect(workingDirectory)).protectedPaths.length) {
        throw Object.assign(new Error("Protected files are still visible to Git. Review the current changes before committing."), {code:"GIT_COMMIT_PROTECTION_REQUIRED"});
      }
    }
    if (input.neverRemind === true) {
      const root = await repositoryPrivateRoot(inspection.repositoryRoot, (cwd, args) => this.gitOutput(cwd, args));
      await publishRepositoryPrivateState(root, WARNING_STATE_PATH, { disabled: true });
    }
    return {
      ...inspection,
      decision: decision || null,
      gitignoreUpdated: ignoring && inspection.protectedPaths.length > 0
    };
  }

  async warningEnabled(root) {
    const main = await repositoryPrivateRoot(root, (cwd, args) => this.gitOutput(cwd, args));
    // Unsafe local-state links must still be shown by commit protection.
    // They cannot be used to read or persist a suppressed-warning preference.
    if (await isSymbolicLink(join(main, ".corptie"))) return true;
    await migrateRepositoryGitState(main, (cwd, args) => this.gitOutput(cwd, args));
    return (await readRepositoryPrivateState(main, WARNING_STATE_PATH))?.disabled !== true;
  }

  async loadRules() {
    if (this.rules) return this.rules;
    if (!this.configPath) throw new Error("Git commit protection configuration is missing.");
    const configuration = JSON.parse(await readFile(this.configPath, "utf8"));
    if (!Array.isArray(configuration.rules)) throw new Error("Git commit protection rules are invalid.");
    this.rules = configuration.rules.filter(validRule);
    return this.rules;
  }

  async gitOutput(cwd, arguments_) {
    const result = await this.runGit(cwd, arguments_);
    return result.stdout;
  }

  async optionalGitOutput(cwd, arguments_) {
    try {
      return await this.gitOutput(cwd, arguments_);
    } catch {
      return null;
    }
  }

  async runGit(cwd, arguments_) {
    return this.execFile("git", ["-C", cwd, ...arguments_], {
      encoding: "utf8",
      maxBuffer: 4 * 1024 * 1024,
      ...(arguments_[0] === "status" ? { env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" } } : {})
    });
  }
}

export function parseStatusPaths(statusRaw) {
  const fields = String(statusRaw ?? "").split("\0");
  const paths = [];
  for (let index = 0; index < fields.length; index += 1) {
    const field = fields[index];
    if (!field) continue;
    const code = field.slice(0, 2);
    const path = field.slice(3);
    if (path) paths.push(path);
    if (code.includes("R") || code.includes("C")) {
      const original = fields[index + 1];
      if (original) paths.push(original);
      index += 1;
    }
  }
  return [...new Set(paths)].sort();
}

function commonProtectedDirectory(paths, root, statusRaw) {
  if (!paths.length || paths.some(path => !path.startsWith(root + "/") || /[\r\n]/u.test(path))) return null;
  // Only untracked paths can actually be excluded by adding ignore rules.
  const untracked = new Set();
  const fields = statusRaw.split("\0");
  for (let index = 0; index < fields.length; index++) {
    const entry = fields[index];
    if (entry.startsWith("?? ")) untracked.add(entry.slice(3));
    if (/[RC]/u.test(entry.slice(0, 2))) index++;
  }
  if (paths.some(path => !untracked.has(path))) return null;
  const parts = paths[0].split("/").slice(0, -1);
  while (!paths.every(path => path.startsWith(parts.join("/") + "/"))) parts.pop();
  return parts.join("/");
}

function literalPattern(path) {
  return "/" + path.replace(/[\\*?\[\] ]/gu, char => "\\" + char);
}

function validRule(rule) {
  return rule && typeof rule.path === "string" && rule.path.trim()
    && (rule.kind === "file" || rule.kind === "directory");
}

function pathMatchesRule(path, rule) {
  return path === rule.path || (rule.kind === "directory" && path.startsWith(`${rule.path}/`));
}

function ignorePatternForRule(rule) {
  // A trailing slash matches only real directories. Corptie can expose the
  // same local configuration path as a symlink shared across Worktrees, so
  // ignore the path name itself and let Git cover either representation.
  return `/${rule.path}`;
}

async function appendGitignore(root, patterns) {
  if (patterns.length === 0) return;
  const path = join(root, ".gitignore");
  if (await isSymbolicLink(path)) throw new Error("Cannot update a symbolic link at .gitignore.");
  let current = "";
  try {
    current = await readFile(path, "utf8");
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
  const existing = new Set(current.split(/\r?\n/).map((line) => line.trim()));
  const additions = [...new Set(patterns)].filter((pattern) => !existing.has(pattern));
  if (additions.length === 0) return;
  const separator = current && !current.endsWith("\n") ? "\n" : "";
  const header = existing.has(MANAGED_HEADER) ? "" : `${MANAGED_HEADER}\n`;
  await writeFile(path, `${current}${separator}${header}${additions.join("\n")}\n`, "utf8");
}

async function isSymbolicLink(path) {
  try {
    return (await lstat(path)).isSymbolicLink();
  } catch (error) {
    if (error?.code === "ENOENT") return false;
    throw error;
  }
}
