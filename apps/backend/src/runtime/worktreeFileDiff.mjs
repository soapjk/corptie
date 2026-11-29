import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { dirname, join } from "node:path";
import { lstat, realpath } from "node:fs/promises";

const exec = promisify(execFile);
const previewLimit = 128 * 1024;
const diffOptions = ["diff", "--no-ext-diff", "--no-textconv", "--no-color", "--submodule=short"];
const unavailable = () => Object.assign(new Error("The selected change is no longer available."), {statusCode:409});

async function git(root, args, maxBuffer) {
  return exec("git", ["--no-pager", "--literal-pathspecs", "-C", root, ...args], {
    encoding:"utf8", maxBuffer, timeout:15000, env:{...process.env, GIT_OPTIONAL_LOCKS:"0"}
  });
}

async function patch(root, args, noIndex = false) {
  try {
    const {stdout} = await git(root, args, previewLimit);
    return {text:stdout, truncated:false};
  } catch (error) {
    if (noIndex && error.code === 1) return {text:error.stdout, truncated:false};
    if (error.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") return {text:error.stdout, truncated:true};
    throw error;
  }
}

export async function readWorktreeFileDiff(root, path) {
  // -z supplies unquoted names and the original name after a rename or copy.
  const {stdout} = await git(root, ["status", "--porcelain=v1", "-z", "--untracked-files=all"], 16 * 1024 * 1024);
  const fields = stdout.split("\0"), files = [];
  for (let i = 0; i < fields.length && fields[i]; i++) {
    const status = fields[i].slice(0, 2);
    const file = {path:fields[i].slice(3), status};
    if (/[RC]/u.test(status)) file.original = fields[++i];
    files.push(file);
  }
  if (path === null) return {files};
  const file = files.find(entry => entry.path === path);
  if (!file) throw unavailable();
  if (file.status === "??") {
    // An untracked embedded repository is reported as a directory. Never diff
    // that directory recursively or open special files as ordinary content.
    if (path.endsWith("/")) return {kind:"directory"};
    const absolute = join(root, path);
    if (await realpath(dirname(absolute)) !== dirname(absolute)) throw unavailable();
    const stat = await lstat(absolute);
    if (!stat.isFile() && !stat.isSymbolicLink()) return {kind:"special"};
    if (stat.size > 8 * 1024 * 1024) return {kind:"large"};
    return {working:await patch(root, [...diffOptions, "--no-index", "--", "/dev/null", path], true)};
  }
  const stagedPaths = file.original ? [file.original, path] : [path];
  const [staged, working] = await Promise.all([
    file.status[0] !== " " ? patch(root, [...diffOptions, "--cached", "--", ...stagedPaths]) : null,
    file.status[1] !== " " ? patch(root, [...diffOptions, "--", path]) : null
  ]);
  return {staged, working};
}
