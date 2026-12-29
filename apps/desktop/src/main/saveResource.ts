import { createHash, randomUUID } from 'node:crypto'
import { open, rename, unlink, type FileHandle } from 'node:fs/promises'
import { basename, dirname, extname, join } from 'node:path'
import { documentSuffixes } from '../bridge/management'
import type { Version } from '../bridge/management'
import type { RemoteManagement } from './management'

type Chunk = Awaited<ReturnType<RemoteManagement['exportChunk']>>

export function canOpenDocument(path: string, mime: string): boolean {
  // Reject Windows alternate streams, deceptive suffixes and device names.
  const name = basename(path)
  return !/[:\x00-\x1f\u202a-\u202e\u2066-\u2069]/u.test(name) &&
    !/^(?:con|aux|prn|nul|com\d|lpt\d)(?:\.|$)/i.test(name) &&
    documentSuffixes(mime)?.includes(extname(name).slice(1).toLowerCase()) === true
}

// Renderer never receives the destination path or file bytes.
export async function saveResource(path: string, version: Version,
  read: (offset: number, hash?: string) => Promise<Chunk>, assertCurrent: () => void) {
  return saveAtomically(path, assertCurrent, async file => {
    let offset = 0
    let hash = version.contentHash
    const digest = createHash('sha256')
    do {
      assertCurrent()
      const page = await read(offset, hash)
      assertCurrent()
      hash ??= page.contentHash
      const bytes = Buffer.from(page.dataBase64, 'base64')
      if (page.version !== version.version || page.contentHash !== hash || page.offset !== offset ||
          page.mimeType !== version.mimeType || page.totalBytes !== version.byteLength ||
          bytes.toString('base64') !== page.dataBase64 || (!bytes.length && page.totalBytes) ||
          bytes.length + offset > page.totalBytes ||
          page.nextOffset !== (bytes.length + offset === page.totalBytes ? null : offset + bytes.length))
        throw new Error('INVALID_RESPONSE')
      await file.writeFile(bytes)
      digest.update(bytes)
      offset += bytes.length
    } while (offset < version.byteLength)
    if (digest.digest('hex') !== hash) throw new Error('INVALID_RESPONSE')
  })
}

export async function saveAtomically(path: string, assertCurrent: () => void, write: (file: FileHandle) => Promise<void>) {
  const temp = join(dirname(path), '.' + randomUUID() + '.partial')
  const file = await open(temp, 'wx', 0o600)
  try {
    await write(file)
    await file.sync()
    await file.close()
    assertCurrent()
    await rename(temp, path)
  } catch (error) {
    await file.close().catch(() => {})
    await unlink(temp).catch(() => {})
    throw error
  }
}
