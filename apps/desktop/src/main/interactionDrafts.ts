import { app, safeStorage } from 'electron'
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { recordEvent, type RecordReply, type RecordRequest } from '../bridge/interaction'

export async function protectedRecord(scope: string, id: string, request: RecordRequest): Promise<RecordReply> {
  const {event,messageId,definitionKey} = request
  const hash = createHash('sha256').update(JSON.stringify([scope,id,messageId,definitionKey])).digest('hex')
  const root = join(app.getPath('userData'),'message-records')
  const path = join(root,hash)
  if (event.kind === 'local') {
    let data
    try { data = await readFile(path) }
    catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return {}; throw e }
    const entry = recordEvent.parse(JSON.parse((await safeStorage.decryptStringAsync(data)).result))
    if (entry.kind !== 'stage') throw new Error('INVALID_RECORD')
    return {draft:entry.draft,override:entry.override}
  }
  if (event.kind !== 'stage') throw new Error('INVALID_RECORD')
  if (!event.draft && !event.override) { await rm(path,{force:true}); return {} }
  if (!safeStorage.isEncryptionAvailable()) throw new Error('STORAGE_UNAVAILABLE')
  await mkdir(root,{recursive:true,mode:0o700})
  const tmp = path+'.'+randomUUID()
  try {
    await writeFile(tmp,await safeStorage.encryptStringAsync(JSON.stringify(event)),{mode:0o600})
    await rename(tmp,path)
  } finally { await rm(tmp,{force:true}) }
  return {}
}
