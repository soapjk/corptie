import assert from 'node:assert/strict'
import {mkdtemp,readFile,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import test from 'node:test'
import {CompletionSounds,notificationOptions,sound,soundKey} from '../src/main/completionSounds'
import {DesktopEvents,defaults} from '../src/main/desktopEvents'

test('completion sounds persist only opaque per-host and per-session choices',async t=>{
  const folder=await mkdtemp(join(tmpdir(),'corptie-tone-'))
  t.after(()=>rm(folder,{recursive:true,force:true}))
  const file=join(folder,'settings.json')
  const key=soundKey('my-server',undefined,'session:my-session')
  const first=new CompletionSounds(file)
  assert.equal(first.read(key),'default')
  await first.set(key,'mail')
  const reopened=new CompletionSounds(file)
  assert.equal(reopened.read(key),'mail')
  assert.equal(reopened.read(soundKey('my-server','second','session:my-session')),'default')
  assert.equal(reopened.read(soundKey('my-server',undefined,'session:other')),'default')
  assert.doesNotMatch(await readFile(file,'utf8'),/my-server|my-session/)
  await reopened.set(key,'default')
  assert.equal(new CompletionSounds(file).read(key),'default')
})

test('system sounds affect only genuine completions, respect silence and escape toast text',()=>{
  const events=new DesktopEvents()
  const options={...defaults,notifications:true,sound:true}
  const status=(executionStatus:string)=>events.observe('local',[{id:'one',title:'A',executionStatus}],options,()=> 'mail')
  assert.deepEqual(status('running'),[])
  assert.equal(status('completed')[0].sound,'mail')
  assert.deepEqual(status('idle'),[])
  assert.equal(status('failed')[0].sound,undefined)
  assert.equal(status('waiting')[0].sound,undefined)
  events.mute('local/one',true)
  status('running')
  assert.deepEqual(status('completed'),[])
  for (const result of [notificationOptions('body',false,'sms'),notificationOptions('body',true,'off')]) {
    assert.equal(result.silent,true)
    assert.ok(!('toastXml' in result))
  }
  assert.equal(sound.safeParse('file:///private.wav').success,false)
  const custom=notificationOptions('x & <audio/>\0😀',true,'message')
  assert.ok('toastXml' in custom)
  assert.match(custom.toastXml!,/x &amp; &lt;audio\/&gt;😀/)
  assert.match(custom.toastXml!,/ms-winsoundevent:Notification\.IM/)
})
