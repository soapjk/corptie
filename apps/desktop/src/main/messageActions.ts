import { z } from 'zod'
import { actions, id, imageQuery, page } from '../client/session'
import type { Connection } from './connection'
import { sessionPath } from './host'

const stamp = z.string().regex(/^[a-f0-9]{64}$/)
const comparison = { tool:z.enum(['vscode','beyond-compare']),fileIndex:z.int().min(0).max(199) }
const change = { itemId: id, turnId: id, route: z.int().nonnegative() }
export const messageOperation = z.discriminatedUnion('op', [
  z.strictObject({ op:z.literal('withdraw'), itemId:id, confirmed:z.literal(true) }),
  z.strictObject({ op:z.literal('restore'), itemId:id }),
  z.strictObject({ op:z.literal('delete'), itemId:id, confirmed:z.literal(true) }),
  z.strictObject({ op:z.literal('preview'), ...change }),
  z.strictObject({ op:z.literal('compare-reviewed'), ...change, ...comparison, changeRevision:stamp, confirmed:z.literal(true) }),
  z.strictObject({ op:z.literal('undo-reviewed'), ...change, changeRevision:stamp, confirmed:z.literal(true) })
])
export type MessageOperation = z.infer<typeof messageOperation>
const receipt = z.object({ schemaVersion:z.literal(1), messageId:id, status:z.enum(['deleted','withdrawn']) })
const withdrawn = z.object({ schemaVersion:z.literal(1), messageId:id, text:z.string().max(16000),
  images:z.array(z.object({ managedPath:z.string().min(1).max(1024), artifactId:id.nullish(), referenceId:id.nullish(),
    version:z.int().positive().nullish(), contentHash:stamp.nullish() })).max(8) })
const preview = z.object({ schemaVersion:z.literal(1), turnId:id, action:z.literal('preview'),
  changeRevision:stamp, paths:z.array(z.string().min(1).max(4096)).min(1).max(200),
  comparisonAvailable:z.literal(true).optional(),diff:z.string().max(256000), truncated:z.boolean(), historical:z.boolean(), undoAvailable:z.boolean().default(false) })
const compared = z.object({ schemaVersion:z.literal(1), turnId:id, action:z.literal('compare-reviewed'),...comparison })
const reversed = z.object({ schemaVersion:z.literal(1), turnId:id, action:z.literal('undo-reviewed') })
const active = new WeakMap<object,Set<string>>()
function check(value:unknown):asserts value { if (!value) throw Error('TARGET_CHANGED') }
export async function messageAction(api:Pick<Connection,'call'|'media'|'deleteUnreceived'>, session:string,
  input:MessageOperation, current:()=>boolean) {
  check(current())
  const base = sessionPath(session)
  const { itemId, op } = input
  const key = JSON.stringify([session, 'turnId' in input ? 'turn' : 'message', 'turnId' in input ? input.turnId : itemId])
  const pending = active.get(api) ?? new Set<string>()
  check(!pending.has(key))
  pending.add(key)
  active.set(api, pending)
  let submitted = false
  try {
    const [caps, history] = await Promise.all([api.call(base+'capabilities'),
      api.call(base+'messages?'+new URLSearchParams({around:itemId}))])
    const available = actions(caps)
    const row = page(history).items.find(r => r.id === itemId)
    check(row && current())
    if ('turnId' in input) {
      check(available.changeRoute === input.route && row.turnId === input.turnId && row.type === 'agentMessage' &&
        row.presentationRole === 'final_answer' && ['complete','completed','succeeded','interrupted','cancelled','failed','stopped'].includes(row.turnStatus ?? ''))
      const path = base+'turns/'+encodeURIComponent(input.turnId)+'/changes/'+input.op
      const binding = {expectedRoutingVersion:input.route}
      if (input.op === 'preview') {
        const result = preview.parse(await api.call(path,binding))
        check(current() && result.turnId === input.turnId)
        return { kind:'preview', result } as const
      }
      submitted = true
      if(input.op==='compare-reviewed') {
        const result=compared.parse(await api.call(path,{...binding,expectedChangeRevision:input.changeRevision,
          tool:input.tool,fileIndex:input.fileIndex,confirmed:true}))
        check(current() && result.turnId===input.turnId && result.tool===input.tool && result.fileIndex===input.fileIndex)
        return {kind:'compared'} as const
      }
      const result = reversed.parse(await api.call(path,{...binding,expectedChangeRevision:input.changeRevision}))
      check(current() && result.turnId === input.turnId)
      return {kind:'undone'} as const
    }
    check(row.type === 'userMessage')
    const path = base+'messages/'+encodeURIComponent(itemId)+'/'
    if (op === 'restore') {
      check(available.withdraw && row.withdrawn)
      const result = withdrawn.parse(await api.call(path+'withdrawn'))
      check(result.messageId === itemId && current())
      const source = page({items:[{id:itemId,type:'userMessage',images:result.images}]}).items[0]
      const images = []
      let bytes = 0
      for (let index=0;index<result.images.length;index++) {
        const image = await api.media(base+'images?'+imageQuery(source,index,false),false)
        check(current())
        bytes += Buffer.byteLength(image.dataBase64,'base64')
        if (bytes > 20*1024*1024) throw Error('RESPONSE_TOO_LARGE')
        images.push(image)
      }
      return {kind:'draft',text:result.text,images} as const
    }
    check(!row.withdrawn && (op === 'withdraw' ? available.withdraw && row.withdrawalAvailable
      : available.deleteUnreceived && row.deletionAvailable))
    submitted = true
    const result = receipt.parse(await (op === 'withdraw' ? api.call(path+'withdraw',{}) : api.deleteUnreceived(session,itemId)))
    check(current() && result.messageId === itemId && result.status === (op === 'withdraw' ? 'withdrawn' : 'deleted'))
    return {kind:result.status} as const
  } catch (error) {
    if (submitted && !(error instanceof Error && /^(AUTH_REQUIRED|CAPABILITY_UNSUPPORTED|MESSAGE_[A-Z_]+|STALE_[A-Z_]+|TURN_CHANGES_CHANGED|COMPARISON_[A-Z_]+|UPDATE_[A-Z_]+)$/.test(error.message)))
      throw Error('COMMAND_OUTCOME_UNCERTAIN')
    throw error
  } finally { pending.delete(key) }
}
export type MessageResult = Awaited<ReturnType<typeof messageAction>>
