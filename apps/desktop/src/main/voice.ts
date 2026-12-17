import { createHash } from 'node:crypto'
import { z } from 'zod'
import type { Connection } from './connection'

const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')
const status = z.object({ uploadId: z.string(), sha256: z.string(), byteLength: z.int(), offset: z.int().nonnegative() })

// Same fixed format and bounded upload protocol as ClientSessionAPI.
export async function stageVoice(connection: Pick<Connection, 'call' | 'uploadChunk'>, base: string,
  voice: { model: string; dataBase64: string }, requestId: string, check: () => void) {
  const bytes = Buffer.from(voice.dataBase64, 'base64')
  if (bytes.length < 12044 || bytes.length > 1440044 || bytes.length % 2 ||
    bytes.toString('latin1', 0, 4) !== 'RIFF' || bytes.readUInt32LE(4) !== bytes.length - 8 ||
    bytes.toString('latin1', 8, 16) !== 'WAVEfmt ' || bytes.readUInt32LE(16) !== 16 ||
    bytes.readUInt16LE(20) !== 1 || bytes.readUInt16LE(22) !== 1 || bytes.readUInt32LE(24) !== 24000 ||
    bytes.readUInt32LE(28) !== 48000 || bytes.readUInt16LE(32) !== 2 || bytes.readUInt16LE(34) !== 16 ||
    bytes.toString('latin1', 36, 40) !== 'data' || bytes.readUInt32LE(40) !== bytes.length - 44) throw new Error('INVALID_AUDIO')
  const sha256 = digest(bytes)
  const path = base + 'image-uploads'
  const uploadId = requestId + '-audio'
  function validate(value: unknown) {
    const current = status.safeParse(value)
    if (!current.success || current.data.uploadId !== uploadId || current.data.sha256 !== sha256 ||
      current.data.byteLength !== bytes.length || current.data.offset > bytes.length) throw new Error('INVALID_UPLOAD')
    return current.data.offset
  }
  check()
  let offset = validate(await connection.call(path, { uploadId, sha256, byteLength: bytes.length, fileName: 'voice.wav' }))
  while (offset < bytes.length) {
    check()
    const chunk = bytes.subarray(offset, offset + 512 * 1024)
    const next = validate(await connection.uploadChunk(path + '/' + uploadId, {
      offset, dataBase64: chunk.toString('base64'), sha256: digest(chunk)
    }))
    if (next !== offset + chunk.length) throw new Error('INVALID_UPLOAD')
    offset = next
  }
  check()
  return { uploadId, sha256, model: voice.model }
}
