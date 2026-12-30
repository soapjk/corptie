import { uiText } from '../bridge/locale'
import { dialog, nativeImage, type BrowserWindow } from 'electron'
import { open } from 'node:fs/promises'
import { join } from 'node:path'
import { Worker } from 'node:worker_threads'

async function scan(file: string) {
  const fd = await open(file, 'r')
  try {
    const info = await fd.stat()
    if (!info.isFile() || !info.size || info.size > 10000000) throw new Error('INVALID_INVITATION')
    let image = nativeImage.createFromBuffer(await fd.readFile())
    if (image.isEmpty()) throw new Error('INVALID_INVITATION')
    const size = image.getSize()
    if (Math.max(size.width, size.height) > 1800)
      image = image.resize(size.width > size.height ? { width: 1800 } : { height: 1800 })
    const pixels = image.toBitmap({ scaleFactor: 1 })
    const { width, height } = image.getSize(1)
    if (!width || !height || pixels.length !== width * height * 4) throw new Error('INVALID_INVITATION')
    return new Promise<string>((resolve, reject) => {
      const worker = new Worker(join(__dirname, 'qr.cjs'), { workerData: { pixels, width, height } })
      const invalid = () => reject(new Error('INVALID_INVITATION'))
      worker.once('message', data => typeof data === 'string' && data ? resolve(data) : invalid())
      worker.once('error', invalid)
      worker.once('exit', invalid)
    })
  } finally { await fd.close() }
}
export async function chooseInvitation(win: BrowserWindow) {
  const result = await dialog.showOpenDialog(win, {
    title: uiText('导入配对二维码', "Import pairing QR code"), properties: ['openFile', 'dontAddToRecent'],
    filters: [{ name: uiText('二维码截图', "QR screenshot"), extensions: ['png', 'jpg', 'jpeg', 'webp'] }]
  })
  if (result.canceled || !result.filePaths.length) return null
  try { return await scan(result.filePaths[0]) }
  catch { throw new Error('INVALID_INVITATION') }
}
