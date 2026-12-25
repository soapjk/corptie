import { z } from 'zod'

const field = z.string().min(1).max(40)
const target = z.int().min(1).max(9999)
export const definitionKey = z.string().regex(/^[0-9a-f]{64}$/)
export const cardSchema = z.object({
  definitionKey, spec:z.object({
    version:z.literal(1),type:z.literal('progress'),title:z.string().min(1).max(60),unit:field,target,
    presentation:z.enum(['compact','quickEntry','grid','stepper','slider','segmented']).optional(),
    items:z.array(z.object({id:field,name:field,target,reps:target.optional(),seconds:target.optional(),
      weightKg:z.number().positive().optional()})).min(1).max(32),
    extras:z.array(z.discriminatedUnion('type',[
      z.object({type:z.literal('rating'),id:field,name:field,labels:z.array(field).min(2).max(7)}),
      z.object({type:z.literal('number'),id:field,name:field,min:z.number(),max:z.number(),unit:field,step:z.number().positive()})
    ])).max(2)
  })
})
const revision = z.string().regex(/^(0|[1-9]\d{0,17})$/)
const values = z.strictObject({items:z.record(z.string().regex(/^i([0-9]|[12]\d|3[01])$/),z.int().nonnegative()),
  extras:z.record(z.string().regex(/^e[01]$/),z.number()),note:z.string().max(300).optional()})
const address = {messageId:z.string().min(1).max(512),definitionKey}
const edit = {expectedRevision:revision,values}
export const recordEvent = z.discriminatedUnion('kind',[
  z.strictObject({kind:z.literal('local')}),
  z.strictObject({kind:z.literal('stage'),override:z.enum(['','slider','stepper','segmented','grid']),
    draft:z.strictObject({revision,values,pending:z.uuid().nullable()}).nullable()}),
  z.strictObject({kind:z.literal('read')}),
  z.strictObject({kind:z.literal('save'),...edit}),
  z.strictObject({kind:z.literal('submit'),...edit,commandId:z.uuid()}),
  z.strictObject({kind:z.literal('receipt'),commandId:z.uuid()})
])
export const recordRequest = z.strictObject({...address, event:recordEvent})
export const recordState = z.object({...address,revision,values,submittedMessageId:z.string().nullable()})
export type RecordState = z.infer<typeof recordState>
export type RecordRequest = z.infer<typeof recordRequest>
export type RecordReply = Partial<RecordState> & {canEdit?:boolean; code?:string; message?:string; rejected?:boolean;
  draft?:Extract<RecordRequest['event'],{kind:'stage'}>['draft']; override?:string}
export type Card = z.infer<typeof cardSchema>
