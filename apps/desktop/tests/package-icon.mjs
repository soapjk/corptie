// Check the built app itself: a PNG in the renderer doesn't set the OS icon.
import assert from 'node:assert/strict'
import { readFile, readdir } from 'node:fs/promises'
import { join } from 'node:path'

const [platform, dir] = process.argv.slice(2)
const art = '../macos/Sources/CopetsMac/Resources'
if (platform === 'win32') {
  const exe = await readFile(join(dir, 'Corptie Desktop.exe'))
  for (const size of [16,32,128,256]) {
    const png = await readFile(join(art, 'AppIcon.iconset', 'icon_' + size + 'x' + size + '.png'))
    assert.ok(exe.includes(png), 'Missing Windows application icon at ' + size + 'px')
  }
} else {
  assert.equal(platform, 'darwin')
  const resources = join(dir, 'Corptie Desktop.app/Contents/Resources')
  const original = await readFile(join(art, 'AppIcon.icns'))
  const icons = (await readdir(resources)).filter(name => name.endsWith('.icns'))
  const files = await Promise.all(icons.map(name => readFile(join(resources, name))))
  assert.ok(files.some(bytes => bytes.equals(original)), 'Missing Corptie application icon')
}
console.log('PASS packaged icon', platform)
