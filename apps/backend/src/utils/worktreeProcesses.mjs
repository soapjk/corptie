import { processDirectories } from "../runtime/system/processes.mjs";
import { resolve, relative, isAbsolute, sep } from 'node:path';
const within = (root, path) => { const r = relative(resolve(root), resolve(path)); return r === '' || (!r.startsWith(`..${sep}`) && r !== '..' && !isAbsolute(r)); };

// A bounded, on-demand compatibility probe for detached Provider shell jobs.
// Open directory handles alone do not count: only process working directories.
export async function worktreeProcesses(path, pidFilter = null) {
  if (!path) return [];
  return (await processDirectories(pidFilter)).filter(entry => within(path,entry.path));
}

// A shared snapshot is only valid for advisory previews. Removal always
// samples live processes again at the Git boundary.
export function worktreeProcessPreview() {
  let snapshot;
  return async path => (await (snapshot ??= processDirectories(null))).filter(entry => within(path,entry.path));
}
