import { packager } from '@electron/packager'
import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createRequire } from 'node:module'

const [platform, arch] = process.argv.slice(2)
const out = await mkdtemp(join(tmpdir(), 'corptie-desktop-'))
const electronVersion = createRequire(import.meta.url)('electron/package.json').version
const resources = resolve('../macos/Sources/CopetsMac/Resources')
// Use the same source art at each scale. An ICO directory can reference
// the existing PNGs directly, including 256px (stored as zero in the header).
async function windowsIcon() {
  const sizes = [16, 32, 64, 128, 256]
  const data = await Promise.all(sizes.map(size => readFile(join(resources, 'AppIcon.iconset',
    size === 64 ? 'icon_32x32@2x.png' : 'icon_' + size + 'x' + size + '.png'))))
  const header = Buffer.alloc(6 + 16 * sizes.length)
  header.writeUInt16LE(1, 2)
  header.writeUInt16LE(sizes.length, 4)
  let offset = header.length
  data.forEach((bytes, i) => {
    const size = sizes[i], entry = 6 + 16 * i
    if (bytes.readUInt32BE(16) !== size || bytes.readUInt32BE(20) !== size) throw Error('Invalid icon size: ' + size)
    header[entry] = header[entry + 1] = size % 256
    header.writeUInt16LE(1, entry + 4)
    header.writeUInt16LE(32, entry + 6)
    header.writeUInt32LE(bytes.length, entry + 8)
    header.writeUInt32LE(offset, entry + 12)
    offset += bytes.length
  })
  const file = join(out, 'Corptie.ico')
  await writeFile(file, Buffer.concat([header, ...data]))
  return file
}
const paths = await packager({
  icon: platform === 'win32' ? await windowsIcon() : join(resources, 'AppIcon.icns'),
  dir: 'dist', out, platform, arch, name: 'Corptie Desktop', electronVersion,
  electronZipDir: process.env.CORPTIE_ELECTRON_ZIPS || undefined,
  ...(platform === 'darwin' && { extendInfo: { NSMicrophoneUsageDescription: '仅在你录制会话语音时使用麦克风。' } }),
  appBundleId: 'com.corptie.desktop.preview', asar: true, prune: false
})
console.log(paths.join('\n'))

if (platform === 'win32') {
  const { buildInstaller } = await import('./windows-installer.mjs')
  await buildInstaller(paths[0], out, arch)
}
