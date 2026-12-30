import { win32 } from "node:path";
import { deviceError } from "./clientDeviceAuthority.mjs";

const invalid = () => { throw deviceError("INVALID_SETTINGS_INPUT",400); };
const stale = () => { throw deviceError("MCP_CONFIG_STALE",409); };
function keys(input,names) {
  if (!input || typeof input!=="object" || Array.isArray(input) ||
      Object.keys(input).length!==names.length || !names.every(k=>Object.hasOwn(input,k))) invalid();
}

function validName(transport,name) {
  return typeof name==="string" && name.length<=128 &&
    !["prototype","constructor","__proto__"].includes(name.toLowerCase()) &&
    (transport==="stdio" ? /^[a-z_][a-z0-9_]*$/i.test(name) : /^[a-z0-9][a-z0-9_-]*$/i.test(name));
}

export function mcpFields(source) {
  const {transport,credentialNames=[]}=source;
  if (!["stdio","sse","http"].includes(transport) || !Array.isArray(credentialNames) ||
      credentialNames.length>16 || credentialNames.some(k=>!validName(transport,k)) ||
      new Set(credentialNames.map(k=>k.toLowerCase())).size!==credentialNames.length) invalid();
  const fields={transport,names:credentialNames};
  if (transport!=="stdio") {
    let target;
    try { target=new URL(source.url); } catch { invalid(); }
    if ((target.protocol!=="https:" && !(target.protocol==="http:" &&
        ["localhost","127.0.0.1","[::1]"].includes(target.hostname))) ||
        target.username || target.password || target.search || target.hash) invalid();
    fields.origin=target.origin;
  }
  return fields;
}

// Only new values travel through this operation. Never carry old credentials to
// executable content or an endpoint supplied by an updated descriptor.
export function mcpCredentials(fields,values,exact=false) {
  if (!Array.isArray(values) || values.length>16 ||
      (exact && values.length!==fields.names.length) || Buffer.byteLength(JSON.stringify(values))>18*1024) invalid();
  const entries=[], seen=new Set();
  for (const pair of values) {
    keys(pair,["name","value"]);
    const {name,value}=pair;
    if (!validName(fields.transport,name) || seen.has(name.toLowerCase()) ||
        typeof value!=="string" || !value.trim() || /[\x00-\x1f\x7f]/.test(value)) invalid();
    seen.add(name.toLowerCase());
    entries.push([name,value]);
  }
  const result=Object.fromEntries(entries);
  if (fields.names.some(k=>!Object.hasOwn(result,k))) invalid();
  return entries.length ? {[fields.transport==="stdio"?"env":"headers"]:result} : {};
}

export async function mcpWrite(write) {
  try { return await write(); }
  catch (error) {
    // CLI diagnostics or HTTP failures may contain private input. Return codes only.
    const code=["MCP_PACKAGE_CHANGED","MCP_CONFIG_STALE","MCP_AUTHENTICATION_REQUIRED","MCP_URL_INVALID",
      "MCP_COMMAND_INVALID","MCP_CREDENTIALS_INVALID","MCP_REMOTE_ADDRESS_DENIED","MCP_TOOLS_EMPTY",
      "DEVICE_AUTH_CHANGED","TARGET_CHANGED"].includes(error?.code) ? error.code : "MCP_SAVE_UNCONFIRMED";
    throw deviceError(code,409);
  }
}

export async function installDirectMcp(service,input,revalidate) {
  keys(input,["name","source","credentials","confirmed","requestId"]);
  if (input.confirmed!==true || typeof input.name!=="string" || !input.name.trim() || input.name.length>120 ||
      input.name!==input.name.trim() || /[\x00-\x1f\x7f]/.test(input.name) ||
      typeof input.requestId!=="string" || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(input.requestId)) invalid();
  const source=input.source;
  const local=source?.transport==="stdio";
  keys(source,local?["transport","command","args"]:["transport","url"]);
  if (local) {
    if (typeof source.command!=="string" || !/^[a-z]:[\\/].+\.exe$/i.test(source.command) ||
        /[\x00-\x1f:]/.test(source.command.slice(2)) || !Array.isArray(source.args) ||
        source.args.length>32 || source.args.some(a=>typeof a!=="string" || a.length>2048 || /[\x00-\x1f]/.test(a))) invalid();
  } else if (typeof source.url!=="string" || source.url.length>2048) invalid();
  const credentials=mcpCredentials(mcpFields(source),input.credentials);
  if ((await service.mcp.list()).some(server=>server.name===input.name)) stale();
  revalidate();
  const result=await mcpWrite(()=>service.mcp.register({name:input.name,installRequestId:input.requestId,
    ...source,...(local && {cwd:win32.dirname(source.command)}),...credentials}));
  if (!result?.serverId || result.name!==input.name || result.sourceKind!=="direct" ||
      result.transport!==source.transport) stale();
  if (!result.idempotentReplay) service.emit("McpServerChanged",{action:"created",entity:{serverId:result.serverId}});
  revalidate();
  return {id:result.serverId,requestId:input.requestId,needsAuth:result.lastCheckStatus==="authentication_required"};
}

export async function replaceDirectCredentials(service,input,review,revalidate) {
  keys(input,["id","token","confirmed","credentials"]);
  const fields=review.detail.server?.credentials;
  if (!fields || review.kind!=="mcp" || input.id!==review.id || input.confirmed!==true || !input.credentials?.length) invalid();
  const credentials=mcpCredentials(fields,input.credentials);
  const expectedConfigRevision=review.detail.server.version;
  const current=await service.mcp.get(review.id);
  if (!current || current.configRevision!==expectedConfigRevision || current.sourceKind!=="direct" ||
      current.builtin || current.serverId!==review.id || current.name!==review.detail.name ||
      JSON.stringify(mcpFields(current))!==JSON.stringify(fields)) stale();
  revalidate();
  const result=await mcpWrite(()=>service.mcp.updateConfig(review.id,{expectedConfigRevision,...credentials}));
  if (result?.serverId!==review.id || result.configRevision!==expectedConfigRevision+1) stale();
  service.emit("McpServerChanged",{action:"updated",entity:{serverId:review.id}});
  revalidate();
  return {id:review.id,token:input.token};
}
