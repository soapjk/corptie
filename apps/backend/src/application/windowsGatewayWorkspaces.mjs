import { createHash } from "node:crypto";
import { win32 } from "node:path";
import { captureHostRoots } from "../runtime/windowsHostDirectories.mjs";
import { deviceError } from "./clientDeviceAuthority.mjs";

const key = path => win32.normalize(path).replace(/\\+$/, "").toLowerCase();
const conflict = () => { throw deviceError("TARGET_CHANGED",409); };

function decisions(settings) {
  return new Map((settings.config.windowsGatewayAccess ?? []).map(row=>[key(row.path),row]));
}

export function gatewayFolders(settings) {
  const paths = settings.settings().gateway?.trustedWorkspaces ?? [];
  const revision = createHash("sha256").update(JSON.stringify([paths,settings.config?.windowsGatewayAccess ?? []])).digest("hex");
  return {revision,paths};
}

// The host inventory also contains directories from earlier sessions. A local
// revocation must still win when a directory reappears through that source.
export async function permittedGatewayWorkspaces(rows,settings) {
  const policySource = settings.config.windowsGatewayAccess;
  const policy = decisions(settings);
  if (!policy.size) return rows;
  const allowed = [];
  for (const row of rows) {
    const entry = policy.get(key(row.path));
    if (!entry) { allowed.push(row); continue; }
    if (!entry.identity || !row.favorite) continue;
    try {
      const [current] = await captureHostRoots([row.path]);
      if (entry.identity === current.identity) allowed.push(row);
    } catch { /* Disconnected, moved and linked roots cannot grant access. */ }
  }
  if (settings.config.windowsGatewayAccess !== policySource) conflict();
  return allowed;
}

export async function changeGatewayFolder(settings,input,revalidate) {
  const {revision,paths} = gatewayFolders(settings);
  if (input.revision!==revision) conflict();
  const add=input.operation==="add";
  let path,identity=null;
  if (add) {
    const [root] = await captureHostRoots([input.path]);
    path=root.path;
    identity=root.identity;
  } else {
    if (input.operation!=="remove" || !Number.isSafeInteger(input.index) || !paths[input.index]) conflict();
    path=paths[input.index];
  }
  const policy=decisions(settings);
  const next=paths.filter(value=>key(value)!==key(path));
  if (add) next.push(path);
  policy.set(key(path),{path,identity});
  await settings.updateGatewayAccess(next,[...policy.values()],async()=>{
    if (add && (await captureHostRoots([path]))[0].identity!==identity) conflict();
    if (gatewayFolders(settings).revision!==revision) conflict();
    revalidate();
  });
  return gatewayFolders(settings);
}
