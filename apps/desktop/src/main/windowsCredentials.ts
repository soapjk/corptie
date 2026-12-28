import { app, safeStorage } from 'electron'
import { spawn } from 'node:child_process'
import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { NativeSession } from './nativeSession'

// The helper is fixed code. Only base64url-encoded DPoP claims go over stdin.
// CNG returns the public point and a P1363 signature, never the private key.
const script = String.raw`
$ErrorActionPreference = 'Stop'
function Encode([byte[]]$bytes) {
  [Convert]::ToBase64String($bytes).TrimEnd('=').Replace('+','-').Replace('/','_')
}
$name = 'Corptie.Desktop.Cloud.v1'
if ([Security.Cryptography.CngKey]::Exists($name)) {
  $key = [Security.Cryptography.CngKey]::Open($name)
} else {
  $options = New-Object Security.Cryptography.CngKeyCreationParameters
  $options.ExportPolicy = [Security.Cryptography.CngExportPolicies]::None
  $options.KeyUsage = [Security.Cryptography.CngKeyUsages]::Signing
  $key = [Security.Cryptography.CngKey]::Create([Security.Cryptography.CngAlgorithm]::ECDsaP256, $name, $options)
}
$signer = [Security.Cryptography.ECDsaCng]::new($key)
$signer.HashAlgorithm = [Security.Cryptography.CngAlgorithm]::Sha256
$point = $key.Export([Security.Cryptography.CngKeyBlobFormat]::EccPublicBlob)
if ($point.Length -ne 72 -or $key.ExportPolicy -ne 0) { throw 'Signing unavailable' }
$x = Encode $point[8..39]
$y = Encode $point[40..71]
$json = '{"alg":"ES256","typ":"dpop+jwt","jwk":{"kty":"EC","crv":"P-256","x":"' + $x + '","y":"' + $y + '"}}'
$head = Encode ([Text.Encoding]::ASCII.GetBytes($json))
while ($null -ne ($claims = [Console]::ReadLine())) {
  $data = $head + '.' + $claims
  $signature = $signer.SignData([Text.Encoding]::ASCII.GetBytes($data))
  [Console]::WriteLine($data + '.' + (Encode $signature))
}
`

function windowsSigner() {
  let current: ReturnType<typeof start> | undefined
  let stop: (() => void) | undefined
  function start() {
    const executable = join(process.env.SystemRoot!, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    const proc = spawn(executable, ['-NoLogo','-NoProfile','-NonInteractive','-Command',script],
      {windowsHide:true, stdio:['pipe','pipe','ignore']})
    const lines = createInterface({input:proc.stdout})
    const queue: {claims:string; resolve:(proof:string) => void; reject:(error:Error) => void; timer:NodeJS.Timeout}[] = []
    const fail = () => {
      if (current === submit) { current = undefined; stop = undefined }
      proc.kill()
      for (const item of queue.splice(0)) {
        clearTimeout(item.timer)
        item.reject(Error('CLOUD_SIGNING'))
      }
    }
    stop = fail
    proc.once('error', fail)
    proc.once('exit', fail)
    proc.stdin.on('error', fail)
    lines.on('line', line => {
      const item = queue[0]
      if (!item || !/^[\w-]+\.[\w-]+\.[\w-]{86}$/.test(line) || line.split('.')[1] !== item.claims) return fail()
      queue.shift()
      clearTimeout(item.timer)
      item.resolve(line)
    })
    function submit(claims: string) {
      return new Promise<string>((resolve, reject) => {
        queue.push({claims, resolve, reject, timer:setTimeout(fail, 10000)})
        proc.stdin.write(claims + '\n')
      })
    }
    return submit
  }
  app.once('will-quit', () => stop?.())
  return (claims: string) => (current ??= start())(claims)
}

export function windowsSession(testing: boolean) {
  const enabled = process.platform === 'win32' && !testing
  const file = join(app.getPath('userData'), 'cloud-authorization.bin')
  return new NativeSession({
    read() {
      if (!enabled) return
      try { return safeStorage.decryptString(readFileSync(file)) }
      catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw Error('CLOUD_STORAGE')
      }
    },
    write(value) {
      if (!enabled || !safeStorage.isEncryptionAvailable()) throw Error('CLOUD_STORAGE')
      writeFileSync(file + '.tmp', safeStorage.encryptString(value), {mode:0o600})
      renameSync(file + '.tmp', file)
    },
    remove() {
      if (!enabled) return
      rmSync(file, {force:true})
      rmSync(file + '.tmp', {force:true})
    }
  }, enabled ? windowsSigner() : async () => { throw Error('CLOUD_SIGNING') })
}
