import { z } from 'zod'
import { id } from '../client/session'

const revision=z.hash('sha256')
const providerId=z.enum(['codex-app-server','claude-sdk','openclacky','antigravity'])
export const engineSetup=z.discriminatedUnion('op',[
  z.strictObject({op:z.literal('renameAccount'),id,name:z.string().trim().min(1).max(80).regex(/^[^\x00-\x1f]+$/),revision}),
  z.strictObject({op:z.literal('removeAccount'),id,revision,listingOnly:z.boolean()}),
  z.strictObject({op:z.literal('importAccount'),id:id.nullable(),revision}),
  z.strictObject({op:z.literal('openRuntime'),providerId}),
  z.strictObject({op:z.literal('checkEngine'),providerId}),
  z.strictObject({op:z.literal('setSource'),providerId:z.literal('claude-sdk'),kind:z.enum(['file','settings'])})
])
export type EngineSetup=z.infer<typeof engineSetup>
export const setupOutcome=z.enum(['updated','canceled','opened','available','unavailable'])
export type SetupOutcome=z.infer<typeof setupOutcome>
