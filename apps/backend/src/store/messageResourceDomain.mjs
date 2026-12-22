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
  if(!reference?.sessionId&&!reference?.logicalSessionId)fail(code);
  const logical=reference.logicalSessionId ? store.getLogicalSession(reference.logicalSessionId)
    : store.getLogicalSessionByLegacySessionId(reference.sessionId);
  if(!logical?.legacySessionId||logical.deletedAt||reference.sessionId&&reference.sessionId!==logical.legacySessionId)fail(code);
  const session=store.getSession(logical.legacySessionId),binding=logical.activeBinding;
  if(!session||session.deletedAt||logical.legacySessionId!==session.id
    ||logical.sessionKind!==session.sessionKind||(logical.projectId??null)!==(session.projectId??null)
    ||(reference?.bindingId??reference?.providerBindingId)&&binding?.bindingId!==(reference.bindingId??reference.providerBindingId)
    ||reference?.routingVersion!=null&&logical?.routingVersion!==reference.routingVersion)fail(code);
  const item=store.getSessionItem(session.id,itemId);
  if(!item)fail(code);
  return {session,item,route:{logicalSessionId:logical.logicalSessionId,bindingId:binding?.bindingId??null,routingVersion:logical.routingVersion}};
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
      return checked({requested,cwd:session.cwd??null,session:{id:session.id,workerSessionId:session.workerSessionId??null,projectId:session.projectId??null},route,
        messageDigest:digest([item.type,item.text,item.createdAt]),reference:identity(reference)},expected,code);
    },
    readDeliveredImageAuthority(reference,itemId,destination,expected=null){
      const code='MESSAGE_IMAGE_UNAVAILABLE';
      if(typeof destination!=='string'||!destination||destination.length>4096)fail(code);
      const {session,item,route}=authority(store,reference,itemId,code);
      if(!['agentMessage','userMessage'].includes(item.type)||!messageResourceLinks(item.text).includes(destination))fail(code);
      const base={session:{id:session.id,projectId:session.projectId??null,workerSessionId:session.workerSessionId??null,sessionKind:session.sessionKind??null,agentId:session.agentId??null,cwd:session.cwd??null},sessionId:session.id,route,messageCreatedAt:item.createdAt??null,messageDigest:digest([item.type,item.text,item.createdAt]),reference:identity(reference)};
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
    readDeletedChildChatResourceScope(workerSessionId,expected=null){
      const code='CHAT_RESOURCE_RECLAMATION_SCOPE_INVALID';
      const task=store.selectOne(`SELECT logical_session_id AS id,parent_logical_session_id,deletion_status
        FROM logical_sessions l WHERE logical_session_id=? AND session_kind='worker'
          AND NOT EXISTS(SELECT 1 FROM coordination_shadow_sessions sh WHERE sh.shadow_session_id=l.logical_session_id)
          AND NOT EXISTS(SELECT 1 FROM coordination_requests rq WHERE rq.shadow_session_id=l.logical_session_id)`,[workerSessionId]);
      if(!task||task.deletion_status!=='deleted'||!task.parent_logical_session_id)fail(code);
      return checked(task,expected,code);
    }
  };
}
