import { win32 } from 'node:path'
import { z } from 'zod'

export function installedDesktop(platform: string, arch: string, packaged: boolean, programFiles: string | undefined, exe: string) {
  return platform === 'win32' && arch === 'x64' && packaged && !!programFiles && win32.isAbsolute(programFiles)
    && win32.join(programFiles, 'Corptie', 'Corptie Desktop.exe').toLowerCase() === win32.normalize(exe).toLowerCase()
}

export function baselineIdentity(version: string, desktop: string | undefined, backend: string | undefined,
  host: { local?: boolean; demo: boolean; online: boolean }) {
  if (!host.local || host.demo || !host.online) throw Error('HOST_UNAVAILABLE')
  if (!z.uuid().safeParse(desktop).success || desktop !== backend) throw Error('BUILD_MISMATCH')
  return { version, desktopBuild: desktop!, backendBuild: backend!, mode: 'windows-host' as const }
}

export type BaselineSnapshot = ReturnType<typeof baselineIdentity> & {
  windows: string; arch: string; cpu: string; logicalCores: number; ramMiB: number
  displays: { widthDip: number; heightDip: number; scale: number; dpi: number; current: boolean }[]
  elapsedFromProcessStartMs: number | null; electronWorkingSetKiB: number; localSubscriptions: number
}
