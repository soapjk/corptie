import { uiText } from '../bridge/locale'
import {z} from 'zod'
import type {Connection} from './connection'
import type {Host} from '../bridge/api'

const text=z.string().trim().min(1).max(4096).regex(/^[^\p{Cc}\p{Cf}]+$/u)
const target=z.strictObject({user:text,hostname:text,port:z.string().regex(/^\d{1,5}$/)})
const fingerprint=z.string().regex(/^SHA256:[A-Za-z0-9+/]{43}$/)
const key={connectionId:z.string().regex(/^ssh-connection:[a-f0-9-]{36}$/),hostIdentity:z.string().regex(/^ssh-host:[0-9a-f]{64}$/)}
const confirmed=z.literal(true)
const review={source:text,target,fingerprint,confirmed}
export const sshRequest=z.discriminatedUnion('op',[
  z.strictObject({op:z.literal('list')}),
  z.strictObject({op:z.literal('inspect'),source:text}),
  z.strictObject({op:z.literal('test'),...review}),
  z.strictObject({op:z.literal('save'),...review,label:text.max(200)}),
  z.strictObject({op:z.enum(['open','remove']),...key,confirmed}),
  z.strictObject({op:z.literal('disconnect'),...key,hostId:z.uuid(),confirmed}),
  z.strictObject({op:z.literal('workspace'),...key,rootPath:text.startsWith('/').refine(v=>!v.split('/').includes('..')),confirmed}),
  z.strictObject({op:z.enum(['status','check']),...key}),
  z.strictObject({op:z.literal('start'),...key,inspectionId:z.uuid(),confirmed}),
  z.strictObject({op:z.literal('upgrade'),...key,inspectionId:z.uuid(),operationId:z.uuid(),confirmed}),
  z.strictObject({op:z.literal('watch'),...key,operationId:z.uuid()}),
  z.strictObject({op:z.literal('cancel'),...key,operationId:z.uuid(),confirmed})
])
const connection=z.object({...key,label:text,hostAlias:text,hostId:z.uuid().optional(),operationId:z.uuid().optional(),active:z.boolean().optional()})
const release=z.object({version:text,buildId:text.optional()}).nullish()
const reply=z.discriminatedUnion('kind',[
  z.object({kind:z.literal('list'),aliases:z.array(text),connections:z.array(connection)}),
  z.object({kind:z.literal('inspection'),target,scanned:z.boolean(),keys:z.array(z.object({algorithm:text,fingerprint})).min(1)}),
  z.object({kind:z.literal('tested'),serviceDetected:z.boolean()}),
  z.object({kind:z.literal('saved'),connection}),
  z.object({kind:z.literal('opened'),hostId:z.uuid()}),
  z.object({kind:z.enum(['disconnected','removed'])}),
  z.object({kind:z.literal('workspace'),workspaceId:text,rootPath:text,count:z.int().nonnegative()}),
  z.object({kind:z.literal('backend'),state:text,current:release,target:release,inspectionId:z.uuid().optional(),
    operationId:z.uuid().optional(),active:z.boolean().optional(),progress:z.number().min(0).max(100).optional(),
    blockers:z.array(z.object({kind:text,count:z.int().positive()})).optional()})
])
export type SshRequest=z.infer<typeof sshRequest>
export type SshReply=z.infer<typeof reply>|{kind:'cancelled'}
export type SavedSsh=z.infer<typeof connection>
const confirmations={
  open:[uiText('连接远程工作区', "Connect remote workspace"),uiText('连接后可在设备选择器中使用该主机。', "The host will appear in the device selector.")],
  disconnect:[uiText('断开当前工作区', "Disconnect this workspace"),uiText('会撤销本机的此条连接授权。请先保存草稿。', "This revokes access for this connection on this device. Save drafts first.")],
  remove:[uiText('移除已保存的连接', "Remove saved connection"),uiText('此操作只移除本机登记。', "Only the local entry will be removed.")],
  workspace:[uiText('登记并检查远程目录', "Register and inspect remote folder"),uiText('在远端只读检查 Git 工作树，不创建会话。', "Inspect remote worktrees in read-only mode without creating a session.")],
  start:[uiText('启动远端后端', "Start remote backend"),uiText('将启动所检查的远端服务。', "Start the inspected remote service.")],
  upgrade:[uiText('升级远端后端', "Upgrade remote backend"),uiText('将上传签名版本并重启。等待运行中的任务结束，可能中断待审批请求。', "Upload a signed release and restart after running tasks finish. Pending approvals may be interrupted.")],
  cancel:[uiText('请求取消升级', "Request cancellation"),uiText('仅在远端允许取消时生效。', "Only available if the remote host permits cancellation.")]
} as const
export async function runSsh(transport:Pick<Connection,'call'>,host:Host,input:SshRequest,
  confirm:(title:string,detail:string,accept:string)=>Promise<boolean>):Promise<SshReply> {
  if (!host.online || !host.local || !host.desktopSsh || host.demo || host.readOnly) throw Error('CAPABILITY_UNAVAILABLE')
  const call=async(command:SshRequest)=>reply.parse(await transport.call('desktop-ssh',command))
  if ('confirmed' in input) {
    if ('source' in input) {
      const {user,hostname,port}=input.target
      const title=input.op==='test'?uiText('测试 SSH 连接', "Test SSH connection"):uiText('保存 SSH 连接', "Save SSH connection")
      if (!await confirm(title+'？',user+'@'+hostname+':'+port+'\n'+input.fingerprint+
        uiText('\n请通过可信渠道核对主机指纹。使用本机 OpenSSH 登录。', "\nVerify the host fingerprint independently. Sign in with local OpenSSH."),title)) return {kind:'cancelled'}
    } else {
      const list=await call({op:'list'})
      const row=list.kind==='list' && list.connections.find(r=>r.connectionId===input.connectionId && r.hostIdentity===input.hostIdentity)
      if (!row || (input.op==='disconnect' && row.hostId!==input.hostId)) throw Error('SSH_HOST_IDENTITY_CHANGED')
      const [title,description]=confirmations[input.op]
      if (!await confirm(title+'？',row.label+' · '+row.hostAlias+'\n'+input.hostIdentity+'\n'+
        ('rootPath' in input?input.rootPath+'\n':'')+description,title)) return {kind:'cancelled'}
    }
  }
  const result=await call(input)
  if (result.kind==='backend' && 'operationId' in input && result.operationId!==input.operationId)
    throw Error('SSH_HOST_IDENTITY_CHANGED')
  return result
}
