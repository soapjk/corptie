import { z } from 'zod'
import { id } from '../client/session'
import type { Connection } from './connection'
const cursor = z.string().regex(/^[1-9][0-9]{0,19}$/)
const member = z.object({ name:z.string(),description:z.string().max(2000),status:id })
const channel = z.object({channelId:id,sessionAId:id,sessionBId:id,status:id,updatedAt:z.string().nullish()})
const directory = z.object({schemaVersion:z.literal(1),channels:z.array(channel).max(500),limited:z.boolean(),
  roles:z.array(member.extend({roleId:id})),services:z.array(member.extend({serviceId:id,roleId:id.nullable()}))})
const history = z.object({schemaVersion:z.literal(1),channelId:id,next:cursor.nullable(),
  messages:z.array(z.object({messageId:id,senderSessionId:id,deliveryIntent:id,body:z.string(),createdAt:z.string(),status:id.nullish()})).max(20)})
export const collaborationOperation = z.discriminatedUnion('op',[
  z.strictObject({op:z.literal('overview')}),
  z.strictObject({op:z.literal('history'),channelId:id,cursor:cursor.optional()})
])
export type CollaborationOperation = z.infer<typeof collaborationOperation>
export async function readCollaboration(api:Pick<Connection,'call'|'local'>,input:CollaborationOperation) {
  if (!api.local) throw Error('LOCAL_USER_REQUIRED')
  if (input.op==='overview') {
    const data = directory.parse(await api.call('local-collaboration'))
    return {kind:'overview',data} as const
  }
  const params = new URLSearchParams({channelId:input.channelId,...(input.cursor && {cursor:input.cursor})})
  const data = history.parse(await api.call('local-collaboration?'+params))
  if (data.channelId!==input.channelId || (data.next && input.cursor && BigInt(data.next)>=BigInt(input.cursor)))
    throw Error('TARGET_CHANGED')
  return {kind:'history',data} as const
}
export type CollaborationResult = Awaited<ReturnType<typeof readCollaboration>>
