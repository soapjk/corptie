import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { installedDesktop, baselineIdentity } from '../src/main/windowsBaseline'
import { LocalBaseline, Samples } from '../src/renderer/app/baseline'

test('acceptance only recognizes the x64 installer destination and live matching host', () => {
  const root = 'C:/Program Files'
  const exe = root + '/Corptie/Corptie Desktop.exe'
  assert.equal(installedDesktop('win32','x64',true,root,exe), true)
  assert.equal(installedDesktop('win32','arm64',true,root,exe), false)
  assert.equal(installedDesktop('win32','x64',false,root,exe), false)
  assert.equal(installedDesktop('darwin','x64',true,root,exe), false)
  assert.equal(installedDesktop('win32','x64',true,root,exe.replace('Corptie/', 'Other/')), false)
  const build = randomUUID(), host = { local: true, demo: false, online: true }
  for (const invalid of [{ demo: true }, { online:false }, { local:false }])
    assert.throws(() => baselineIdentity('1',build,build,{ ...host,...invalid }), /HOST_UNAVAILABLE/)
  assert.throws(() => baselineIdentity('1',build,randomUUID(),host), /BUILD_MISMATCH/)
  assert.throws(() => baselineIdentity('1',undefined,undefined,host), /BUILD_MISMATCH/)
  assert.equal(baselineIdentity('1',build,build,host).backendBuild, build)
})

test('samples preserve the first fixed window and use nearest rank, excluding invalid observations', () => {
  const samples = new Samples(20)
  assert.equal(samples.summary().p95Ms, null)
  for (const value of [NaN, -1, Infinity]) samples.add(value)
  for (let i=20; i>0; --i) samples.add(i)
  samples.add(1000)
  assert.deepEqual(samples.summary(), { count:20, target:20, p50Ms:10, p95Ms:19 })
})

test('no fake timings, identifiers or remote data in incomplete baseline', () => {
  const scope = randomUUID()
  const baseline = new LocalBaseline(scope)
  baseline.count('external',10000)
  const build = randomUUID()
  const snapshot = { ...baselineIdentity('1',build,build,{ local:true,online:true,demo:false }),
    windows:'11', arch:'x64', cpu:'cpu', logicalCores:4, ramMiB:4096, displays:[], elapsedFromProcessStartMs:120,
    electronWorkingSetKiB:1024, localSubscriptions:0 }
  const report = baseline.summary(snapshot)
  assert.deepEqual(report.missing, ['page','subscription','scroll','stream','startup','history'])
  assert.equal(JSON.stringify(report).includes(scope),false)
  assert.equal(report.maxMessages,0)
})
