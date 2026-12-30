import { createHash, randomUUID } from "node:crypto";
import { win32 } from "node:path";

const revision = value=>createHash("sha256").update(JSON.stringify(value)).digest("hex");
const reject = code=>{throw Error(code);};
const selectedJson = path=>typeof path==="string" && /^[a-z]:[\\/]/i.test(path) &&
  !/[\x00-\x1f:]/.test(path.slice(2)) && win32.extname(path).toLowerCase()===".json";

// Only the local desktop child process can request this projection. Neither
// account credentials nor profile paths are included in the renderer state.
function describeAccounts(accounts) {
  const rows=accounts.accounts.map(a=>({
    id:a.id, name:a.accountLabel, alias:a.name ?? "", ready:!!a.canSelect, current:!!a.isDefault,
    canLogin:!!a.canReauthorize, canDelete:!!a.canDelete, listingOnly:!!a.removesListingOnly,
    sessions:a.sessionCount ?? 0, loginRequired:!!a.loginRequired
  }));
  const canImport=!!accounts.capabilities?.import && accounts.sourceKinds?.includes("file")===true;
  const canRename=!!accounts.capabilities?.rename;
  return {accounts:rows,canImport,canRename,revision:revision([rows,canImport,canRename])};
}

async function editAccount(account, input) {
  const current=await account();
  if (current.activeLogin) reject("CODEX_LOGIN_PENDING");
  const view=describeAccounts(current);
  if (view.revision!==input.revision || input.confirmed!==true) reject("ACCOUNT_CHANGED");
  const row=view.accounts.find(a=>a.id===input.id);
  let change;
  if (input.op==="importAccount" && view.canImport && (input.id===null || row?.canLogin) && selectedJson(input.path)) {
    change={action:"import",source:{kind:"file",path:input.path},...(row && {accountId:row.id})};
  } else if (input.op==="renameAccount" && view.canRename && row && typeof input.name==="string" &&
        input.name.trim() && input.name.length<=80 && !/[\x00-\x1f]/.test(input.name)) {
    change={action:"rename",accountId:row.id,name:input.name.trim()};
  } else if (input.op==="removeAccount" && row?.canDelete && !row.current && row.listingOnly===input.listingOnly) {
    change={action:"delete",accountId:row.id};
  } else reject("CAPABILITY_UNSUPPORTED");
  const result=await account(change);
  const after=describeAccounts(result.accounts);
  const assigned=after.accounts.find(a=>a.id===(row?.id ?? result.accountId));
  if ((change.action==="delete" && assigned) || (change.action==="rename" && assigned?.alias!==change.name) ||
      (change.action==="import" && (!assigned || assigned.id!==result.accountId))) reject("ACCOUNT_OUTCOME_UNCERTAIN");
  return {outcome:"updated"};
}

async function engineSetup(setup,input) {
  const {providerId:id}=input;
  if (!["codex-app-server","claude-sdk","openclacky","antigravity"].includes(id)) reject("CAPABILITY_UNSUPPORTED");
  const provider=setup.provider(id);
  const adapter=setup.runtimeSettings?.adapters?.[id];
  if(input.op==="openRuntime") {
    const directory=provider.accounts ? provider.resolveEnvironment?.()?.home : adapter?.runtimeDirectory;
    if(typeof directory!=="string" || !/^[a-z]:[\\/]/i.test(directory))reject("RUNTIME_UNAVAILABLE");
    return {directory};
  }
  const inspect=async()=>{
    const row=await setup.row(provider,true);
    if(row.checkState==="checking")reject("CONFIGURATION_BUSY");
    return {revision:revision([id,row.path,row.enabled,row.accounts?.selectedAccountId,row.runtime?.source]),
      path:row.path,executable:row.executable,enabled:row.enabled,mode:row.program?.mode ?? "manual"};
  };
  const row=await inspect();
  if(input.op==="review")return {revision:row.revision,executable:row.executable,name:provider.name};
  if(input.revision!==row.revision || input.confirmed!==true)reject("TARGET_CHANGED");
  if(input.op==="checkEngine") {
    if(!row.executable || !row.enabled || !provider.probe)reject("CAPABILITY_UNSUPPORTED");
    const checked=await setup.check({providerId:id,path:row.path,selectionMode:row.mode,checkId:randomUUID()});
    return {outcome:checked.checkState==="available" ? "available" : "unavailable"};
  }
  if(input.op!=="setSource" || id!=="claude-sdk" || !["file","settings"].includes(input.kind) ||
      !adapter?.sourceKinds?.includes(input.kind) || !selectedJson(input.path))reject("CAPABILITY_UNSUPPORTED");
  await setup.saveSettings(null,{prepare:async()=>{
    if((await inspect()).revision!==input.revision)reject("TARGET_CHANGED");
    return {providers:[{providerId:id,enabled:row.enabled,confirmSource:true,source:{kind:input.kind,path:input.path}}]};
  }});
  const source=setup.runtimeSettings.sources[id];
  if(source?.kind!==input.kind || source.path!==input.path)reject("ACCOUNT_OUTCOME_UNCERTAIN");
  return {outcome:"updated"};
}
export function desktopProviderSetup(setup) {
  const providerId = "codex-app-server";
  const account = input => setup.accountOperation(providerId, input);
  let loginId;
  return async input => {
    let {action,accountId}=input;
    if(action==="engineSetup")return engineSetup(setup,input);
    if(action==="accountReview") {
      const current=await account();
      return {enabled:setup.isEnabled(providerId),pending:!!loginId || !!current.activeLogin,...describeAccounts(current)};
    }
    if(action==="editAccount") {
      if(loginId)reject("CODEX_LOGIN_PENDING");
      return editAccount(account,input);
    }
    let accounts, url;
    if (action === "login") {
      const result = await account({ action, accountId });
      loginId = result.flow.id;
      url = result.flow.authUrl;
      accounts = result.accounts;
    } else if (action === "cancelLogin" && loginId) {
      accounts = (await account({ action, loginId })).accounts;
      loginId = undefined;
    } else if (action === "account" && loginId) {
      const result = await account({ action: "loginStatus", loginId });
      accounts = result.accounts;
      if (result.flow.state !== "pending") {
        loginId = undefined;
        if (result.flow.state !== "completed" || !result.accountId) throw new Error("CODEX_LOGIN_FAILED");
        accountId = result.accountId;
      }
    } else if (action !== "account" && action !== "select") throw new Error("INVALID_INPUT");
    if (accountId && action !== "login") {
      await setup.saveSettings(null, { prepare: () => ({
        providers: [{ providerId, enabled: true, accountId }]
      }) });
      if (!setup.state.completed) await setup.complete();
      accounts = undefined;
    }
    accounts ??= await account();
    return { url, enabled: setup.isEnabled(providerId), pending: Boolean(loginId),
      ...describeAccounts(accounts) };
  };
}
