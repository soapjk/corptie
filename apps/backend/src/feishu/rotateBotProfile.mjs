import { randomUUID } from "node:crypto";
import { execFileAsync, fetchBotIdentity, larkCliEnvironment, runWithInput } from "./feishuCliRuntime.mjs";
import { deviceError } from "../application/clientDeviceAuthority.mjs";

const stale = () => { throw deviceError("TARGET_CHANGED",409); };
const failed = () => { throw deviceError("FEISHU_UPDATE_UNCONFIRMED",409); };

export function canRotateBot(bot) {
  return bot.enabled===false && bot.runtime==="stopped" && bot.connectionStatus==="disabled" &&
    bot.transportType==="lark-cli" && bot.cardActions?.status!=="running" &&
    ["feishu","lark"].includes(bot.brand) && typeof bot.appId==="string" &&
    /^[a-zA-Z0-9_-]{1,128}$/.test(bot.appId) && !!bot.profile && !!bot.updatedAt;
}

const runtime={
  add:(cli,bot,profile,secret)=>runWithInput(cli,["profile","add","--name",profile,
    "--app-id",bot.appId,"--brand",bot.brand,"--app-secret-stdin"],secret+"\n"),
  identity:(cli,profile)=>fetchBotIdentity(cli,profile,{env:larkCliEnvironment(cli),
    execFile:(file,args,options)=>execFileAsync(file,args,{...options,timeout:15000,windowsHide:true})}),
  remove:(cli,profile)=>execFileAsync(cli,["profile","remove",profile],{
    windowsHide:true,timeout:5000,maxBuffer:1024*1024,env:larkCliEnvironment(cli)
  })
};

// The bot, bindings and delivery cursors keep their IDs. The old profile stays
// usable until the CLI and the identity endpoint both confirm its replacement.
export async function rotateBotProfile(gateway,bot,secret,checkCurrent,cli=runtime) {
  const {cliPath,identityCliPath,store}=gateway;
  if (!cliPath || !identityCliPath) throw deviceError("FEISHU_CLI_MISSING",409);
  if (!canRotateBot(bot)) stale();
  const next="corptie-"+randomUUID();
  const matches=(items,name)=>{
    const rows=items.filter(p=>p.name===name);
    return rows.length===1 && rows[0].appId===bot.appId && (rows[0].brand??"feishu")===bot.brand;
  };
  const discard=async name=>{
    try {
      if (!/^corptie-[a-f0-9-]{36}$/i.test(name) ||
          !matches(await gateway.listProfiles(),name) || (await store.listFeishuBots()).some(b=>b.profile===name)) return false;
      await cli.remove(cliPath,name);
      return true;
    } catch { return false; }
  };
  let created=false,writing=false;
  try {
    const before=await gateway.listProfiles();
    if (!matches(before,bot.profile) || before.some(p=>p.name===next)) stale();
    await checkCurrent();
    await cli.add(cliPath,bot,next,secret);
    created=true;
    const remote=await cli.identity(identityCliPath,next);
    const inventory=await gateway.listProfiles();
    if (!remote?.open_id || (bot.remoteOpenId && remote.open_id!==bot.remoteOpenId) ||
        !matches(inventory,next) || !matches(inventory,bot.profile)) stale();
    await checkCurrent();
    writing=true;
    const result=await store.updateFeishuBot(bot.id,{profile:next,lastError:null},{
      profile:bot.profile,updatedAt:bot.updatedAt,appId:bot.appId,brand:bot.brand
    });
    if (!result) { writing=false; stale(); }
    if (result.profile!==next || result.id!==bot.id || !result.managedProfile || result.enabled) failed();
    return {id:bot.id,cleanupPending:!!bot.managedProfile && !(await discard(bot.profile))};
  } catch (error) {
    // A transport failure after the write may mean the new profile is live.
    // Never remove either profile or retry the update in that case.
    if (created && !writing && !(await discard(next))) failed();
    if (!writing && ["TARGET_CHANGED","DEVICE_AUTH_CHANGED"].includes(error?.code))
      throw deviceError(error.code,409);
    failed();
  }
}
