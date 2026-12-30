import {z} from 'zod'

export const rootAction=z.discriminatedUnion('op',[
  z.strictObject({op:z.literal('status')}),
  z.strictObject({op:z.literal('choose')}),
  z.strictObject({op:z.literal('restart'),operationId:z.string().min(1).max(128)})
])
export const rootState=z.object({
  source:z.string().min(1).max(32767),target:z.string().max(32767).nullable(),
  phase:z.enum(['idle','preflight','quiescing','checkpointing','copying','verifying','switching',
    'restartRequired','reconnecting','completed','failed']),
  moving:z.boolean(),restartRequired:z.boolean(),operationId:z.string().max(128).nullable(),
  error:z.string().regex(/^[A-Z_]{3,64}$/).nullable()
})
export type RootAction=z.infer<typeof rootAction>
export type RootState=z.infer<typeof rootState>
