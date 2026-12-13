import {isMainThread} from 'node:worker_threads';
import {createHash} from 'node:crypto';
import {isAbsolute,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {messageResourceLinks,parseArtifactDestination} from '../application/messageResourceLinks.mjs';
const fail=code=>{throw Object.assign(new Error('Message resource is unavailable or not permitted.'),{code,statusCode:code==='CHAT_RESOURCE_RECLAMATION_SCOPE_INVALID'?409:404});};
const digest=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const identity=reference=>({sessionId:reference?.sessionId,logicalSessionId:reference?.logicalSessionId,bindingId:reference?.bindingId??reference?.providerBindingId,routingVersion:reference?.routingVersion});
function authority(store,reference,itemId,code){
  if(typeof itemId!=='string'||!itemId||itemId.length>512)fail(code);
  const id=reference?.sessionId??reference?.logicalSessionId;
  const logical=reference?.logicalSessionId ? store.getLogicalSession(reference.logicalSessionId)
    : store.getLogicalSession(id)??store.getLogicalSessionByLegacySessionId(id);
  if(reference?.sessionId && reference?.logicalSessionId && reference.sessionId!==logical?.legacySessionId
      && reference.sessionId!==logical?.logicalSessionId)fail(code);
  const session=store.getSession(logical?.legacySessionId??id),binding=logical?.activeBinding;
  if(!session||session.deletedAt||reference?.logicalSessionId&&logical?.logicalSessionId!==reference.logicalSessionId
    ||(reference?.bindingId??reference?.providerBindingId)&&binding?.bindingId!==(reference.bindingId??reference.providerBindingId)
    ||reference?.routingVersion!=null&&logical?.routingVersion!==reference.routingVersion)fail(code);
  const item=store.getSessionItem(session.id,itemId);
  if(!item)fail(code);
  return {session,item,route:logical?{logicalSessionId:logical.logicalSessionId,bindingId:binding?.bindingId??null,routingVersion:logical.routingVersion}:null};
}
function absolute(value,cwd,code){
  let path;
  try{path=value.startsWith('file:')?fileURLToPath(value):/^[a-z][a-z0-9+.-]*:/i.test(value)?null:decodeURIComponent(value);}catch{fail(code);}
  if(!path||!isAbsolute(path)&&(!cwd||!isAbsolute(cwd)))fail(code);
  return resolve(...(isAbsolute(path)?[path]:[cwd,path]));
}
function checked(result,expected,code){const fingerprint=digest(result);if(expected&&expected!==fingerprint)fail(code);return {...result,fingerprint};}
export function createMessageResourceDomain(store){
  if(isMainThread)throw new Error('Message resource authorization requires the database Worker.');
  return {
    readMessageFileAuthority(reference,itemId,path,expected=null){
      const code='MESSAGE_RESOURCE_UNAVAILABLE';
      if(typeof path!=='string'||!path||path.length>4096)fail(code);
      const {session,item,route}=authority(store,reference,itemId,code);
      if(!['agentMessage','userMessage','imageView'].includes(item.type))fail(code);
      const requested=absolute(path,session.cwd,code),links=item.type==='imageView'?[String(item.text??'').trim()]:messageResourceLinks(item.text);
      if(!links.some(link=>{try{return absolute(link,session.cwd,code)===requested;}catch{return false;}}))fail(code);
      return checked({requested,cwd:session.cwd??null,session:{id:session.id,taskId:session.taskId??null,projectId:session.projectId??null},route,
        messageDigest:digest([item.type,item.text,item.createdAt]),reference:identity(reference)},expected,code);
    },
    readDeliveredImageAuthority(reference,itemId,destination,expected=null){
      const code='MESSAGE_IMAGE_UNAVAILABLE';
      if(typeof destination!=='string'||!destination||destination.length>4096)fail(code);
      const {session,item,route}=authority(store,reference,itemId,code);
      if(!['agentMessage','userMessage'].includes(item.type)||!messageResourceLinks(item.text).includes(destination))fail(code);
      const base={session:{id:session.id,projectId:session.projectId??null,taskId:session.taskId??null,sessionKind:session.sessionKind??null,agentId:session.agentId??null,cwd:session.cwd??null},sessionId:session.id,route,messageCreatedAt:item.createdAt??null,messageDigest:digest([item.type,item.text,item.createdAt]),reference:identity(reference)};
      if(destination.startsWith('corptie-image:')){
        const source=store.getSessionItem(session.id,destination.slice('corptie-image:'.length));let metadata;
        try{metadata=JSON.parse(source?.rawMetadataJSON??'{}');}catch{fail(code);}
        const images=source?.images??metadata.images;
        if(!Array.isArray(images)||images.length!==1||typeof images[0]?.managedPath!=='string')fail(code);
        return checked({...base,kind:'managed',managedPath:images[0].managedPath,fileName:images[0].fileName??'image',sourceDigest:digest(images)},expected,code);
      }
      const pin=parseArtifactDestination(destination);if(!pin)fail(code);
      return checked({...base,kind:'artifact',...pin},expected,code);
    },
    readDeletedChildChatResourceScope(taskId,expected=null){
      const code='CHAT_RESOURCE_RECLAMATION_SCOPE_INVALID';
      const task=store.selectOne('SELECT id,parent_task_id,deletion_status FROM tasks WHERE id=?',[taskId]);
      if(!task||task.deletion_status!=='deleted'||!task.parent_task_id)fail(code);
      return checked(task,expected,code);
    }
  };
}
