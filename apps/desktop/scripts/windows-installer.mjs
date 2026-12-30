import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { cp, readFile, writeFile } from 'node:fs/promises'
import { isAbsolute, join, resolve } from 'node:path'

export async function buildInstaller(app, stage, arch) {
  const { CORPTIE_WINDOWS_TOOLS: tools, CORPTIE_MAKENSIS: compiler, CORPTIE_WINDOWS_OUTPUT: output } = process.env
  if (process.platform !== 'win32' || arch !== 'x64' || !tools || !compiler || !isAbsolute(tools) || !isAbsolute(compiler))
    throw Error('Build on Windows x64. Specify CORPTIE_WINDOWS_TOOLS and CORPTIE_MAKENSIS as absolute paths.')
  const { version } = JSON.parse(await readFile('package.json', 'utf8'))
  if (version !== JSON.parse(await readFile('../backend/package.json', 'utf8')).version)
    throw Error('The desktop and backend release versions must match.')
  // The packaged host and standalone Node expose different crypto providers.
  execFileSync(join(app, 'Corptie Desktop.exe'), ['--import', 'tsx', 'tests/windowsCloud.test.ts'], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, windowsHide: true, stdio: 'inherit', timeout: 30000
  })
  const file = output || join(stage, 'Corptie-Setup-' + version + '-x64.exe')
  if (!isAbsolute(file) || !file.endsWith('.exe')) throw Error('Specify an absolute .exe output path.')
  const backend = join(stage, 'host')
  const run = (file, args) => execFileSync(file, args, { stdio: 'inherit', windowsHide: true })
  run(process.execPath, [resolve('../backend/scripts/package-windows.mjs'), backend])
  await cp(tools, join(backend, 'tools'), { recursive: true, errorOnExist: true, force: false })
  run(join(backend, 'tools/git/cmd/git.exe'), ['--version'])
  run(join(backend, 'tools/python/python.exe'), ['-I', '-c', 'import psutil; print(psutil.__version__)'])
  const config = process.env.CORPTIE_WINDOWS_UPDATE_CONFIG
  if (config) {
    if (!isAbsolute(config)) throw Error('Specify an absolute CORPTIE_WINDOWS_UPDATE_CONFIG path.')
    const { tsImport } = await import('tsx/esm/api')
    const { trustedRelease } = await tsImport('../src/main/windowsUpdate.ts', import.meta.url)
    const policy = trustedRelease(JSON.parse(await readFile(config, 'utf8')))
    await writeFile(join(app, 'resources', 'windows-update.json'), JSON.stringify(policy), { flag: 'wx' })
  }
  const build = randomUUID()
  await writeFile(join(backend, 'desktop-build'), build)
  await writeFile(join(app, 'resources', 'desktop-build'), build)
  run(compiler, ['/V2', '/DVERSION=' + version, '/DOUTPUT=' + file, '/DAPP=' + app,
    '/DHOST=' + backend, '/DICON=' + join(stage, 'Corptie.ico'), resolve('scripts/windows-installer.nsi')])
  console.log('Corptie Windows x64', build, file)
}
