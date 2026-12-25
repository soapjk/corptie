import test from 'node:test'
import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import {chromium} from 'playwright-core'

const root = new URL('../../../packages/CorptieConversation/Sources/CorptieConversation/Resources/InteractionWeb/',import.meta.url)
const executablePath = process.env.CHROME_PATH || (process.platform === 'darwin'
  ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
  : process.platform === 'win32' ? 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe' : '/usr/bin/chromium')

test('offline card module: touch layouts, local previews, explicit zero, conflict and one final submission', {timeout:45000}, async t=>{
  const browser = await chromium.launch({executablePath,headless:true,args:['--use-mock-keychain','--password-store=basic','--disable-background-networking']})
  t.after(()=>browser.close())
  const page = await browser.newPage({viewport:{width:390,height:844},hasTouch:true})
  page.setDefaultTimeout(3500)
  const failures = []
  page.on('pageerror',e=>failures.push(e.message))
  await page.route('**/*',async route=>{
    const path = new URL(route.request().url()).pathname
    if (path === '/') return route.fulfill({contentType:'text/html',body:'<!doctype html><meta charset=utf-8><div id="root"></div>'})
    if (!['/lit.mjs','/card.mjs'].includes(path)) return route.abort()
    await route.fulfill({contentType:'text/javascript',body:await readFile(new URL(path.slice(1),root))})
  })
  await page.goto('https://card.test/')
  await page.evaluate(async()=>{
    const module = await import('/card.mjs')
    window.setup = (count,presentation)=>{
      window.card?.dispose()
      window.events = []
      window.saves = 0
      const spec = {version:1,title:'今日训练',unit:'组',type:'progress',target:3,presentation,
        items:Array.from({length:count},(_,i)=>({id:'i'+i,name:['单杠','俯卧撑','哑铃弯举'][i]||'动作 '+i,target:3,reps:8})),
        extras:[{id:'e0',type:'number',name:'时长',min:0,max:120,step:5,unit:'分钟'},
          {id:'e1',type:'rating',name:'体感',labels:['很轻松','轻松','适中','吃力','很吃力']}]}
      window.card = module.mountInteraction(document.querySelector('#root'),spec,async event=>{
        window.events.push(event)
        if(event.kind==='read') return {revision:'0',values:{items:{},extras:{}},canEdit:true}
        if(event.kind==='save') return {revision:String(++window.saves),values:event.values}
        if(event.kind==='submit') return {messageId:'record'}
        return {}
      })
    }
    window.layout = module.layout
    window.Controller = module.RecordController
    window.setup(3)
  })
  const button = name=>page.getByRole('button',{name,exact:true})
  await page.locator('.row.slider').first().waitFor()
  assert.equal(await button('发送记录 ↑').isEnabled(),false)
  const timings = await page.locator('.row input').first().evaluate(el=>{
    const elapsed = []
    for (let n=0;n<100;n++) {
      el.value=String(n%4)
      const start=performance.now()
      el.dispatchEvent(new Event('input'))
      elapsed.push(performance.now()-start)
    }
    return elapsed.sort((a,b)=>a-b)[94]
  })
  t.diagnostic('100 local previews, handler p95 '+timings.toFixed(2)+' ms (excludes paint)')
  assert.equal(await page.evaluate(()=>window.events.filter(e=>!['read','local'].includes(e.kind)).length),0)
  await page.locator('.row input').first().evaluate(el=>el.dispatchEvent(new Event('change')))
  await page.waitForFunction(()=>window.saves===1)
  assert.equal(await page.locator('.row.finish').count(),1)
  await button('滑杆 ▾').click()
  await button('点选').click()
  await button('单杠 2组').click()
  await button('俯卧撑 3组').click()
  await button('哑铃弯举 0组').click()
  assert.equal(await page.locator('.total').innerText(),'5 / 9 组')
  await button('哑铃弯举 1组').click()
  await page.getByRole('button',{name:/补充记录/}).click()
  await button('增加时长').click()
  await page.getByRole('button',{name:/适中/}).click()
  await button('发送记录 ↑').evaluate(el=>{el.click();el.click()})
  await button('查看').waitFor()
  const sent = await page.evaluate(()=>window.events.filter(e=>e.kind==='submit'))
  assert.equal(sent.length,1)
  assert.deepEqual(sent[0].values,{items:{i0:2,i1:3,i2:1},extras:{e0:5,e1:2}})
  await page.evaluate(()=>window.setup(6))
  await page.locator('.row.segmented').first().waitFor()
  await button('单杠 0组').click()
  assert.equal(await button('发送记录 ↑').isEnabled(),true)
  await page.evaluate(()=>window.card.receive({revision:'3',values:{items:{i0:1},extras:{}}}))
  await button('采用最新记录').click()
  assert.equal(await page.locator('.total').innerText(),'1 / 18 组')
  await page.evaluate(()=>window.setup(10))
  await page.locator('.grid').waitFor()
  assert.equal(await page.locator('.grid .row').count(),10)
  await page.getByRole('button',{name:'单杠 增加一组'}).first().click()
  await page.setViewportSize({width:320,height:700})
  await page.locator('.row.stepper').first().waitFor()
  assert.equal(await page.locator('.total').innerText(),'1 / 30 组')
  for(const width of [320,375,390,768,1100]) {
    await page.setViewportSize({width,height:844})
    await page.waitForFunction(()=>document.body.scrollWidth<=innerWidth)
  }
  await page.evaluate(()=>window.setup(10,'slider'))
  await page.locator('.row.slider').first().waitFor()
  assert.deepEqual(await page.evaluate(()=>{
    const spec = (n,target,presentation)=>({items:Array.from({length:n},()=>({target})),presentation})
    return [window.layout(spec(32,100),350),window.layout(spec(10,3),350,'stepper'),
      window.layout(spec(3,3,'quickEntry'),350),window.layout(spec(10,3,'grid'),350,'',1.5),
      window.layout(spec(10,3,'compact'),450)].map(m=>m.selected)
  }),['stepper','stepper','segmented','stepper','grid'])
  const recovery = await page.evaluate(async()=>{
    let local, revision = '0', values = {items:{},extras:{}}, commands = 0, saves = 0
    let connected = true
    const receipts = []
    const request = async e=>{
      if (e.kind === 'local') return local || {}
      if (e.kind === 'stage') { local = e; return {} }
      if (e.kind === 'read') {
        if (!connected) throw {code:'OFFLINE'}
        return {revision,values,canEdit:true}
      }
      if (e.kind === 'save') {
        saves++
        values = e.values
        revision = '1'
        return {revision,values}
      }
      if (e.kind === 'submit') { commands++; throw {code:'OFFLINE'} }
      if (e.kind === 'receipt') { receipts.push(e.commandId); return {} }
    }
    const create = ()=>new window.Controller(request,()=>{})
    const first = create()
    await first.open()
    connected = false
    first.offline()
    first.change('items','i0',0)
    await first.flush()
    const offline = [local.draft.values.items.i0,saves,commands]
    first.dispose()
    connected = true
    const second = create()
    await second.open()
    await second.flushing
    second.change('items','i0',2)
    await second.submit()
    const pending = local.draft.pending
    second.dispose()
    const third = create()
    await third.open()
    await third.submit()
    const locked = third.locked && receipts.length===1 && receipts[0]===pending
    third.receive({revision:'2',submittedMessageId:'done',values:local.draft.values})
    await third.writes
    const final = [third.submitted,third.values.items.i0,local.draft]
    third.dispose()
    return {offline,saves,commands,locked,final}
  })
  assert.deepEqual(recovery,{offline:[0,0,0],saves:1,commands:1,locked:true,final:['done',2,null]})
  assert.deepEqual(failures,[])
})
