import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile, readdir, realpath, stat } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export function parseGitWorktreePorcelain(value) {
  const input = Buffer.isBuffer(value) ? value.toString("utf8") : String(value ?? "");
  const records = [];
  let current = null;

  for (const field of input.split("\0")) {
    if (!field) {
      if (current) {
        records.push(current);
        current = null;
      }
      continue;
    }

    const separatorIndex = field.indexOf(" ");
    const key = separatorIndex >= 0 ? field.slice(0, separatorIndex) : field;
    const data = separatorIndex >= 0 ? field.slice(separatorIndex + 1) : "";

    if (key === "worktree") {
      if (current) records.push(current);
      current = emptyWorktreeRecord(data);
      continue;
    }

    if (!current) continue;

    switch (key) {
      case "HEAD":
        // Git represents an unborn branch in `worktree list --porcelain` with
        // the all-zero object id. It is a sentinel, not a commit that callers
        // may safely pass back to `git worktree add`.
        current.headOid = normalizedHeadOid(data);
        break;
      case "branch":
        current.branchRef = data || null;
        current.branchName = shortBranchName(data);
        break;
      case "detached":
        current.isDetached = true;
        break;
      case "bare":
        current.isBare = true;
        break;
      case "locked":
        current.isLocked = true;
        current.lockReason = data || null;
        break;
      case "prunable":
        current.isPrunable = true;
        current.pruneReason = data || null;
        break;
      default:
        current.unknownFields.push({ key, value: data || null });
        break;
    }
  }

  if (current) records.push(current);
  return records;
}

function normalizedHeadOid(value) {
  const oid = String(value ?? "").trim();
  if (!oid || /^(?:0{40}|0{64})$/.test(oid)) return null;
  return oid;
}

export async function listGitWorktrees(workingDirectory, options = {}) {
  const run = options.execFile ?? execFileAsync;
  const result = await run(
    "git",
    ["-C", workingDirectory, "worktree", "list", "--porcelain", "-z"],
    {
      encoding: null,
      maxBuffer: options.maxBuffer ?? 4 * 1024 * 1024,
      timeout: options.timeoutMs ?? 10000
    }
  );
  return parseGitWorktreePorcelain(result.stdout);
}

export async function inspectGitWorkspace(workingDirectory, options = {}) {
  const run = options.execFile ?? execFileAsync;
  const resolveRealpath = options.realpath ?? realpath;
  const requestedPath = resolve(String(workingDirectory));
  const inspectionStartedAt = performance.now();
  const result = await run(
    "git",
    [
      "-C", requestedPath, "rev-parse", "--path-format=absolute",
      "--show-toplevel", "--git-dir", "--git-common-dir"
    ],
    { encoding: "utf8", maxBuffer: 1024 * 1024, timeout: options.timeoutMs ?? 10000 }
  );
  const gitCompletedAt = performance.now();
  const [topLevel, gitDir, commonGitDir, ...unexpected] = String(result.stdout ?? "")
    .split(/\r?\n/u)
    .filter((value) => value.length > 0);
  if (!topLevel || !gitDir || !commonGitDir || unexpected.length > 0) {
    const error = new Error("git rev-parse returned an invalid workspace identity snapshot");
    error.code = "GIT_WORKSPACE_IDENTITY_INVALID";
    throw error;
  }
  const [canonicalPath, gitDirCanonicalPath, commonGitDirCanonicalPath] = await Promise.all([
    resolveRealpath(topLevel),
    resolveRealpath(gitDir),
    resolveRealpath(commonGitDir)
  ]);
  const completedAt = performance.now();
  if (completedAt - inspectionStartedAt > 100) console.warn(`[workspace-identity-latency] ${JSON.stringify({
    timestamp: new Date().toISOString(), gitAndCallbackMs: Math.round(gitCompletedAt-inspectionStartedAt),
    realpathAndCallbackMs: Math.round(completedAt-gitCompletedAt)
  })}`);
  const repositoryId = stableId("repository", commonGitDirCanonicalPath);
  return {
    repositoryId,
    worktreeId: stableId("worktree", `${repositoryId}\0${gitDirCanonicalPath}`),
    path: topLevel,
    canonicalPath,
    gitDirCanonicalPath,
    commonGitDirCanonicalPath,
    isMain: gitDirCanonicalPath === commonGitDirCanonicalPath
  };
}

// Linked worktree IDs derive from the administrative directory. Its gitdir
// backlink survives a missing checkout and follows a git worktree move.
export async function linkedWorktreeRegistrations(anchor, requestedIds = null) {
  const directory = resolve(anchor.commonGitDirCanonicalPath, "worktrees");
  const entries = await readdir(directory, { withFileTypes: true }).catch(error => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  const registrations = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const gitDirCanonicalPath = resolve(directory, entry.name);
    const worktreeId = stableId("worktree", `${anchor.repositoryId}\0${gitDirCanonicalPath}`);
    if (requestedIds && !requestedIds.has(worktreeId)) continue;
    const backlink = await readFile(resolve(gitDirCanonicalPath, "gitdir"), "utf8").catch(error => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (!backlink) continue;
    const path = dirname(resolve(gitDirCanonicalPath, backlink.replace(/\n$/, "")));
    registrations.push({ repositoryId: anchor.repositoryId, worktreeId, path, gitDirCanonicalPath });
  }
  return registrations;
}

// Reads only explicit operation participants. It never enumerates sibling worktrees
// or computes an inventory fingerprint. Existing registration accepts partial rows.
export async function createScopedGitWorkspaceSnapshot(workingDirectory, options = {}) {
  const run = options.execFile ?? execFileAsync;
  const anchor = options.anchor ?? await inspectGitWorkspace(workingDirectory, options);
  const observedAt = options.inspectedAt ?? new Date().toISOString();
  const records = [anchor, ...(options.worktrees ?? [])];
  if (options.includeMain) records.push(dirname(anchor.commonGitDirCanonicalPath));
  const seen = new Set();
  const worktrees = [];
  for (const item of records) {
    const path = typeof item === "string" ? item : item.canonicalPath || item.path;
    if (!path || seen.has(resolve(path))) continue;
    seen.add(resolve(path));
    try {
      const identity = item === anchor ? anchor : await inspectGitWorkspace(path, options);
      if (worktrees.some(row => row.worktreeId === identity.worktreeId)) continue;
      if (identity.repositoryId !== anchor.repositoryId) throw new Error("Operation directory belongs to another repository.");
      const head = await run("git", ["-C", path, "rev-parse", "--verify", "HEAD"],
        { encoding: "utf8", maxBuffer: 1024 * 1024 }).catch(() => null);
      const branch = await run("git", ["-C", path, "symbolic-ref", "--quiet", "HEAD"],
        { encoding: "utf8", maxBuffer: 1024 * 1024 }).catch(() => null);
      const branchRef = String(branch?.stdout ?? "").trim() || null;
      const lockReason = await readFile(resolve(identity.gitDirCanonicalPath, "locked"), "utf8").catch(() => null);
      worktrees.push({ ...identity, headOid: normalizedHeadOid(head?.stdout), branchRef,
        branchName: shortBranchName(branchRef ?? ""), isDetached: !branchRef, isBare: false,
        isLocked: lockReason !== null, lockReason, isPrunable: false, pruneReason: null,
        availability: "available", observedAt });
    } catch (error) {
      if (typeof item === "string" || !item.worktreeId) throw error;
      const absent = await stat(path).then(() => false, failure => failure.code === "ENOENT");
      const marker = item.gitDirCanonicalPath && await stat(item.gitDirCanonicalPath).then(() => true, () => false);
      const lockReason = item.gitDirCanonicalPath
        ? await readFile(resolve(item.gitDirCanonicalPath, "locked"), "utf8").catch(() => null) : null;
      worktrees.push({ ...item, availability: absent ? "missing" : "invalid",
        isPrunable: absent && (item.gitDirCanonicalPath ? Boolean(marker) : item.isPrunable === true),
        isLocked: item.gitDirCanonicalPath ? lockReason !== null : item.isLocked === true,
        lockReason: item.gitDirCanonicalPath ? lockReason : item.lockReason,
        inspectionError: error.message, observedAt });
    }
  }
  return { partial: true, repository: { id: anchor.repositoryId,
    commonGitDirCanonicalPath: anchor.commonGitDirCanonicalPath },
    worktrees, inventoryVersion: anchor.worktreeId, observedAt };
}

export async function createGitWorkspaceSnapshot(workingDirectory, options = {}) {
  const inspectedAt = options.inspectedAt ?? new Date().toISOString();
  const anchor = await inspectGitWorkspace(workingDirectory, options);
  const inventory = await listGitWorktrees(workingDirectory, options);
  const worktrees = await mapConcurrentOrdered(
    inventory,
    options.inspectionConcurrency ?? 8,
    async (record) => {
      try {
        const identity = await inspectListedGitWorktree(record, anchor, options);
        return {
          ...record,
          ...identity,
          availability: "available",
          observedAt: inspectedAt
        };
      } catch (error) {
        return {
          ...record,
          repositoryId: anchor.repositoryId,
          worktreeId: stableId("missing-worktree", `${anchor.repositoryId}\0${record.path}`),
          canonicalPath: null,
          gitDirCanonicalPath: null,
          commonGitDirCanonicalPath: anchor.commonGitDirCanonicalPath,
          isMain: false,
          availability: record.isPrunable ? "missing" : "invalid",
          inspectionError: error.message,
          observedAt: inspectedAt
        };
      }
    }
  );

  if (worktrees.some(row => row.availability !== "available")) {
    const registrations = await linkedWorktreeRegistrations(anchor);
    const byPath = new Map(registrations.map(row => [row.path, row]));
    for (const row of worktrees) {
      if (row.availability !== "available") Object.assign(row, byPath.get(row.path));
    }
  }
  const inventoryVersion = createHash("sha256")
    .update(JSON.stringify(worktrees.map(worktreeSnapshotFingerprint)))
    .digest("hex");
  return {
    repository: {
      id: anchor.repositoryId,
      commonGitDirCanonicalPath: anchor.commonGitDirCanonicalPath,
      discoveredAt: inspectedAt,
      lastValidatedAt: inspectedAt
    },
    worktrees,
    inventoryVersion,
    observedAt: inspectedAt
  };
}

async function inspectListedGitWorktree(record, anchor, options) {
  if (record.isBare) return inspectGitWorkspace(record.path, options);
  try {
    return await inspectListedGitWorktreeFromMarker(record, anchor, options);
  } catch {
    const identity = await inspectGitWorkspace(record.path, options);
    if (identity.repositoryId !== anchor.repositoryId) {
      throw new Error(`Worktree ${record.path} resolved to another repository`);
    }
    return identity;
  }
}

export async function inspectListedGitWorktreeFromMarker(record, anchor, options = {}) {
  const resolveRealpath = options.realpath ?? realpath;
  const read = options.readFile ?? readFile;
  const inspectPath = options.stat ?? stat;
  const markerPath = resolve(record.path, ".git");
  const [canonicalPath, markerStat] = await Promise.all([
    resolveRealpath(record.path),
    inspectPath(markerPath)
  ]);
  let gitDirPath = markerPath;
  if (!markerStat.isDirectory()) {
    const marker = String(await read(markerPath, "utf8"));
    const match = marker.match(/^gitdir:\s*(.+?)\s*$/m);
    if (!match?.[1]) throw new Error(`Worktree ${record.path} has an invalid .git file`);
    gitDirPath = resolve(dirname(markerPath), match[1]);
  }
  const gitDirCanonicalPath = await resolveRealpath(gitDirPath);
  return {
    repositoryId: anchor.repositoryId,
    worktreeId: stableId("worktree", `${anchor.repositoryId}\0${gitDirCanonicalPath}`),
    path: record.path,
    canonicalPath,
    gitDirCanonicalPath,
    commonGitDirCanonicalPath: anchor.commonGitDirCanonicalPath,
    isMain: gitDirCanonicalPath === anchor.commonGitDirCanonicalPath
  };
}

async function mapConcurrentOrdered(values, concurrency, transform) {
  const items = Array.from(values);
  if (items.length === 0) return [];
  const results = new Array(items.length);
  const workerCount = Math.min(
    items.length,
    Math.max(1, Number.isFinite(concurrency) ? Math.floor(concurrency) : 1)
  );
  let nextIndex = 0;
  await Promise.all(Array.from({ length: workerCount }, async () => {
    while (nextIndex < items.length) {
      const index = nextIndex++;
      results[index] = await transform(items[index], index);
    }
  }));
  return results;
}

function emptyWorktreeRecord(path) {
  return {
    path,
    headOid: null,
    branchRef: null,
    branchName: null,
    isDetached: false,
    isBare: false,
    isLocked: false,
    lockReason: null,
    isPrunable: false,
    pruneReason: null,
    unknownFields: []
  };
}

function shortBranchName(ref) {
  const prefix = "refs/heads/";
  return ref.startsWith(prefix) ? ref.slice(prefix.length) : ref || null;
}

function stableId(namespace, value) {
  return `${namespace}:${createHash("sha256").update(value).digest("hex")}`;
}

function worktreeSnapshotFingerprint(worktree) {
  return {
    worktreeId: worktree.worktreeId,
    path: worktree.path,
    gitDirCanonicalPath: worktree.gitDirCanonicalPath,
    availability: worktree.availability,
    headOid: worktree.headOid,
    branchRef: worktree.branchRef,
    isDetached: worktree.isDetached,
    isLocked: worktree.isLocked,
    isPrunable: worktree.isPrunable
  };
}
