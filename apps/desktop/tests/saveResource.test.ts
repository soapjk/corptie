import assert from 'node:assert/strict'
import test from 'node:test'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { canOpenDocument, saveAtomically, saveResource } from '../src/main/saveResource'
import { RemoteManagement } from '../src/main/management'
import type { Host } from '../src/bridge/api'

test('authorized download writes only an intact pinned version and cleans up interrupted exports', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'corptie-file-test-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const path = join(dir, 'video.html')
  const sample = process.env.CORPTIE_TEST_ARTIFACT_FILE
  const bytes = sample ? await readFile(sample) : Buffer.alloc(900000, 0x35)
  const hash = createHash('sha256').update(bytes).digest('hex')
  const selected = { version: 2, byteLength: bytes.length, mimeType: 'text/html', isKept: false }
  for (const fault of ['connection', 'hash', 'offset', '']) {
    const api = new RemoteManagement({ async call(path, body) {
      assert.equal(path, 'resources/artifact%3Aone/commands')
      const { offset, ...args } = body as { offset: number }
      assert.deepEqual(args, { action: 'export_chunk', version: 2, expectedRevision: 3,
        hash: offset ? hash : undefined, confirmed: true })
      if (fault === 'connection' && offset) throw new Error('DISCONNECTED')
      const end = Math.min(offset + 768 * 1024, bytes.length)
      return { schemaVersion: 2, artifactId: 'artifact:one', version: 2, offset: fault === 'offset' ? 1 : offset,
        nextOffset: end === bytes.length ? null : end, totalBytes: bytes.length, mimeType: 'text/html',
        contentHash: offset && fault === 'hash' ? 'f'.repeat(64) : hash, dataBase64: bytes.subarray(offset, end).toString('base64') }
    } }, {} as Host)
    const write = saveResource(path, selected, (offset, hash) => api.exportChunk('artifact:one', 3, 2, offset, hash), () => {})
    if (fault) { await assert.rejects(write); assert.deepEqual(await readdir(dir), []) }
    else { await write; assert.ok((await readFile(path)).equals(bytes)) }
  }
})

test('open only a completed copy whose chosen extension matches an approved MIME type', async t => {
  assert.equal(canOpenDocument('Report.PDF', 'application/pdf; charset=utf-8'), true)
  assert.equal(canOpenDocument('Book.xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'), true)
  for (const name of ['report.pdf.exe', 'report.pdf ', 'report.html', 'report.xlsm', 'report:other.pdf', 'con.pdf', 'report\u202epdf.pdf'])
    assert.equal(canOpenDocument(name, 'application/pdf'), false)
  assert.equal(canOpenDocument('report.pdf', 'text/html'), false)
  assert.equal(canOpenDocument('notebook.cmd', 'text/plain'), false)
  const dir = await mkdtemp(join(tmpdir(), 'corptie-cancel-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  await assert.rejects(saveAtomically(join(dir, 'file.txt'), () => { throw new Error('TARGET_CHANGED') },
    file => file.writeFile('content')), /TARGET_CHANGED/)
  assert.deepEqual(await readdir(dir), [])
})
