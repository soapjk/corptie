import { build as bundle } from 'esbuild'
import { build } from 'vite'
import { mkdir, rm, writeFile, copyFile, readdir } from 'node:fs/promises'

await rm('dist', { recursive: true, force: true })
await mkdir('dist')
await Promise.all(['main', 'preload', 'qr'].map(target => bundle({
  entryPoints: ['src/' + target + '/index.ts'], bundle: true, platform: 'node',
  target: 'node22', format: 'cjs', outfile: 'dist/' + target + '.cjs',
  external: ['electron', 'bufferutil', 'utf-8-validate'],
  define: { 'process.env.WS_NO_BUFFER_UTIL': 'true', 'process.env.WS_NO_UTF_8_VALIDATE': 'true' }
})))
await build({
  base: './', publicDir: false, build: {
    outDir: 'dist/ui', target: 'chrome136', cssCodeSplit: false,
    rollupOptions: { input: 'src/renderer/index.tsx', output: {
      entryFileNames: 'app.js', assetFileNames: '[name][extname]',
      manualChunks(id) {
        if (id.includes('node_modules')) return 'vendor'
      }
    }}
  }
})
await copyFile('../macos/Sources/CopetsMac/Resources/AppIcon.png', 'dist/ui/icon.png')
const roles = '../macos/Sources/CopetsMac/Resources/BuiltinRoleAvatars'
await mkdir('dist/ui/roles')
for (const file of await readdir(roles)) {
  if (/^[a-z-]+\.png$/.test(file)) await copyFile(roles+'/'+file,'dist/ui/roles/'+file)
}
await copyFile('node_modules/@noble/ciphers/LICENSE', 'dist/noble-ciphers-LICENSE')
await copyFile('../../packages/CorptieConversation/Sources/CorptieConversation/Resources/AppleDeviceImages-LICENSE',
  'dist/AppleDeviceImages-LICENSE')
await writeFile('dist/package.json', JSON.stringify({ name: 'corptie-desktop', version: process.env.npm_package_version, main: 'main.cjs' }))
