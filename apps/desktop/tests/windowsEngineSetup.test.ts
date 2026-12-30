import assert from 'node:assert/strict'
import test from 'node:test'
import {engineSetup} from '../src/bridge/engineSetup'

const revision='a'.repeat(64)
test('account dialogs never accept renderer supplied programs, auth data, or paths',()=>{
  const input={op:'importAccount',id:null,revision}
  assert.ok(engineSetup.safeParse(input).success)
  assert.ok(engineSetup.safeParse({...input,id:'selected'}).success)
  for(const fields of [{path:'C:/file.json'},{secret:'value'},{revision:''},{id:'../other'},{confirmed:true}])
    assert.equal(engineSetup.safeParse({...input,...fields}).success,false)
  const rename={op:'renameAccount',revision,id:'target',name:'新账号'}
  assert.ok(engineSetup.safeParse(rename).success)
  for(const name of ['','a\nb','a'.repeat(81)])assert.equal(engineSetup.safeParse({...rename,name}).success,false)
  assert.equal(engineSetup.safeParse({op:'removeAccount',id:'target',revision}).success,false)
  assert.ok(engineSetup.safeParse({op:'removeAccount',id:'target',revision,listingOnly:true}).success)
})

test('only installed providers have diagnostic actions and only Claude accepts a source file',()=>{
  for(const providerId of ['claude-sdk','openclacky','codex-app-server','antigravity','unknown']){
    for(const op of ['openRuntime','checkEngine']){
      assert.equal(engineSetup.safeParse({op,providerId}).success,providerId!=='unknown')
      assert.equal(engineSetup.safeParse({op,providerId,path:'C:/forged'}).success,false)
    }
    for(const kind of ['file','settings','other'])
      assert.equal(engineSetup.safeParse({op:'setSource',providerId,kind}).success,providerId==='claude-sdk' && kind!=='other')
  }
})
